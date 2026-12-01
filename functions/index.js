'use strict';

// I.M.G GAMING - Firebase Functions backend (Node.js 20)
// This backend intentionally does NOT accept arbitrary game events from clients.
// Competitive/gameplay achievements remain locked until a game has trusted server validation.

const crypto = require('node:crypto');
const functionsV1 = require('firebase-functions/v1');
const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { onDocumentCreated } = require('firebase-functions/v2/firestore');
const { initializeApp } = require('firebase-admin/app');
const { getFirestore, FieldValue, Timestamp } = require('firebase-admin/firestore');
const catalog = require('./achievement-catalog.json');

initializeApp();
const db = getFirestore();

const REGION = 'europe-west1';
const TIME_ZONE = 'Africa/Cairo';
const MAX_LEVEL = 100;
const DAILY_COINS = 50;
const WEEKLY_STREAK_BONUS = 500;

const PLAY_SESSION_TIMEOUT_MS = 120000;
const PLAY_HEARTBEAT_MIN_INTERVAL_MS = 45000;
const PLAY_HEARTBEAT_MAX_SECONDS = 90;
const PLAY_INTERVAL_SECONDS = 600;

const ALLOWED_COIN_REWARDS = [
  100, 250, 500, 1000, 2000, 5000
];

const BASE_ACHIEVEMENTS = Array.isArray(catalog.achievements)
  ? catalog.achievements
  : [];

const SECRET_ACHIEVEMENT = catalog.secretAchievement;

if (BASE_ACHIEVEMENTS.length !== 150 || !SECRET_ACHIEVEMENT) {
  throw new Error(
    'Achievement catalog must contain exactly 150 base achievements and one secret achievement.'
  );
}

// ------------------------------------
// FIRESTORE REFERENCES
// ------------------------------------

const playerRef = (uid) =>
  db.collection('players').doc(uid);

const publicProfileRef = (uid) =>
  db.collection('publicProfiles').doc(uid);

const globalEntryRef = (uid) =>
  db.collection('leaderboards')
    .doc('global')
    .collection('entries')
    .doc(uid);

const inventoryRef = (uid) =>
  db.collection('inventory')
    .doc(uid)
    .collection('items');

const achievementProgressRef = (uid, id) =>
  db.collection('achievementProgress')
    .doc(uid)
    .collection('items')
    .doc(id);

const playerAchievementRef = (uid, id) =>
  db.collection('playerAchievements')
    .doc(uid)
    .collection('items')
    .doc(id);

const achievementReceiptRef = (uid, id) =>
  db.collection('achievementReceipts')
    .doc(uid)
    .collection('items')
    .doc(id);

const playSessionRef = (uid, sessionId) =>
  db.collection('playSessions')
    .doc(uid)
    .collection('sessions')
    .doc(sessionId);

const achievementQueueRef = (uid, eventId) => {
  const key = crypto.createHash('sha256')
    .update(`${uid}:${eventId}`)
    .digest('hex');

  return db.collection('achievementEventQueue').doc(key);
};

function queueAchievementEvent(
  transaction,
  uid,
  eventName,
  payload
) {
  const eventId = String(payload?.eventId || '');

  if (!/^[A-Za-z0-9_-]{1,180}$/.test(eventId)) {
    throw new HttpsError(
      'invalid-argument',
      'Invalid queued achievement event ID.'
    );
  }

  transaction.set(
    achievementQueueRef(uid, eventId),
    {
      uid,
      eventName,
      payload,
      createdAt: FieldValue.serverTimestamp()
    },
    { merge: true }
  );
}

function derivedEventId(prefix, eventId) {
  const digest = crypto.createHash('sha256')
    .update(String(eventId))
    .digest('hex')
    .slice(0, 40);

  return `${prefix}-${digest}`;
}

// ------------------------------------
// GENERAL HELPERS
// ------------------------------------

function requireAuth(request) {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'Sign in first.');
  }

  return request.auth.uid;
}

function safeInteger(value, min, max, label) {
  if (
    !Number.isSafeInteger(value) ||
    value < min ||
    value > max
  ) {
    throw new HttpsError(
      'invalid-argument',
      `Invalid ${label}.`
    );
  }

  return value;
}

function egyptDate(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(date);

  const values = Object.fromEntries(
    parts.map((p) => [p.type, p.value])
  );

  return `${values.year}-${values.month}-${values.day}`;
}

function dayDifference(previous, current) {
  const a = Date.parse(`${previous}T00:00:00Z`);
  const b = Date.parse(`${current}T00:00:00Z`);

  return Math.round((b - a) / 86400000);
}

function activeBoost(boost, now = Date.now()) {
  if (
    !boost ||
    boost.multiplier !== 2 ||
    !boost.expiresAt
  ) {
    return false;
  }

  const expiry =
    typeof boost.expiresAt.toMillis === 'function'
      ? boost.expiresAt.toMillis()
      : new Date(boost.expiresAt).getTime();

  return Number.isFinite(expiry) && expiry > now;
}

function nextLevelCost(level) {
  if (level === 1) return 100;
  if (level === 2) return 150;
  if (level === 3 || level === 4) return 200;

  return 300 + (level - 5) * 100;
}

// ------------------------------------
// PUBLIC PROFILE AND LEADERBOARD SYNC
// ------------------------------------

function addPublicRankingWrites(
  transaction,
  uid,
  player,
  patch = {}
) {
  const level = patch.level ?? player.level ?? 1;
  const totalXp = patch.totalXp ?? player.totalXp ?? 0;

  const displayName =
    patch.displayName ?? player.displayName ?? 'Player';

  const avatarId =
    patch.avatarId ?? player.avatarId ?? 'default';

  const achievementsCompleted =
    patch.achievementsCompleted ??
    player.achievementsCompleted ??
    0;

  transaction.set(
    publicProfileRef(uid),
    {
      uid,
      displayName,
      avatarId,
      level,
      totalXp,
      achievementsCompleted,
      updatedAt: FieldValue.serverTimestamp()
    },
    { merge: true }
  );

  transaction.set(
    globalEntryRef(uid),
    {
      uid,
      displayName,
      avatarId,
      level,
      totalXp,
      updatedAt: FieldValue.serverTimestamp()
    },
    { merge: true }
  );
}

// ------------------------------------
// XP AND LEVEL SYSTEM
// ------------------------------------

function grantXpInTransaction(
  transaction,
  uid,
  player,
  requestedAmount
) {
  if (
    !Number.isSafeInteger(requestedAmount) ||
    requestedAmount <= 0
  ) {
    return {
      requestedXp: 0,
      awardedXp: 0,
      level: player.level || 1,
      levelsGained: 0,
      milestoneBoosts: []
    };
  }

  let level = Math.min(
    MAX_LEVEL,
    Math.max(1, player.level || 1)
  );

  let xp = Math.max(0, player.xp || 0);
  let totalXp = Math.max(0, player.totalXp || 0);

  const boosted = activeBoost(player.activeXpBoost);

  let remaining =
    requestedAmount * (boosted ? 2 : 1);

  let awardedXp = 0;
  let levelsGained = 0;

  const milestoneBoosts = [];

  while (remaining > 0 && level < MAX_LEVEL) {
    const needed = nextLevelCost(level) - xp;

    const add = Math.min(remaining, needed);

    xp += add;
    remaining -= add;

    awardedXp += add;
    totalXp += add;

    if (xp >= nextLevelCost(level)) {
      xp = 0;
      level += 1;
      levelsGained += 1;

      // Every tenth level grants a stored XP boost.
      if (level % 10 === 0 && level < MAX_LEVEL) {
        const boostId = `milestone-xp-${level}`;

        const boostDoc =
          inventoryRef(uid).doc(boostId);

        transaction.set(
          boostDoc,
          {
            type: 'xp_boost',
            multiplier: 2,
            durationMinutes: 60,
            status: 'stored',
            source: 'level_milestone',
            milestoneLevel: level,
            createdAt: FieldValue.serverTimestamp()
          },
          { merge: true }
        );

        milestoneBoosts.push({
          id: boostId,
          level
        });
      }
    }
  }

  transaction.update(
    playerRef(uid),
    {
      level,
      xp,
      totalXp,
      xpToNextLevel:
        level >= MAX_LEVEL
          ? 0
          : nextLevelCost(level) - xp,
      updatedAt: FieldValue.serverTimestamp()
    }
  );

  addPublicRankingWrites(
    transaction,
    uid,
    player,
    { level, totalXp }
  );

  return {
    requestedXp: requestedAmount,
    awardedXp,
    level,
    levelsGained,
    milestoneBoosts
  };
}

// ------------------------------------
// COIN SYSTEM
// ------------------------------------

function grantCoinsInTransaction(player, requestedAmount) {
  if (
    !Number.isSafeInteger(requestedAmount) ||
    requestedAmount <= 0
  ) {
    return 0;
  }

  return requestedAmount *
    (activeBoost(player.activeCoinsBoost) ? 2 : 1);
}

// ------------------------------------
// ADMIN SECURITY
// ------------------------------------

async function verifyAdmin(uid) {
  const snapshot = await db
    .collection('admins')
    .doc(uid)
    .get();

  if (
    !snapshot.exists ||
    snapshot.data().active !== true
  ) {
    throw new HttpsError(
      'permission-denied',
      'Admin access required.'
    );
  }
}

// ------------------------------------
// PLAYER PROFILE CREATION
// PROFILE UPDATE AND DAILY CHECK-IN
// ------------------------------------

function buildDefaultPlayer(uid, email = null, displayName = 'Player') {
  const cleanName = String(displayName || 'Player').trim().slice(0, 24);

  return {
    uid,
    email,
    displayName: cleanName.length >= 2 ? cleanName : 'Player',
    avatarId: 'default',
    profileVisibility: 'limited',
    level: 1,
    xp: 0,
    totalXp: 0,
    xpToNextLevel: 100,
    coins: 0,
    achievementsCompleted: 0,
    attendanceStreak: 0,
    lastCheckInDate: null,
    activeXpBoost: null,
    activeCoinsBoost: null,

    // Play session tracking.
    activePlaySessionId: null,
    totalPlayActivitySeconds: 0,
    playTimeRemainderSeconds: 0,
    playTimeIntervalsPending: 0,

    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp()
  };
}

exports.createPlayerProfile =
  functionsV1.region(REGION).auth.user().onCreate(async (user) => {
    const uid = user.uid;
    const pRef = playerRef(uid);

    await db.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(pRef);

      if (!snapshot.exists) {
        const player = buildDefaultPlayer(
          uid,
          user.email || null,
          user.displayName || 'Player'
        );

        transaction.create(pRef, player);
        addPublicRankingWrites(transaction, uid, player);
      }

      queueAchievementEvent(
        transaction,
        uid,
        'site_login',
        {
          eventId: `site-login-${uid}`,
          amount: 1,
          value: 1
        }
      );
    });
  });

// ------------------------------------
// UPDATE PLAYER PROFILE
// ------------------------------------

exports.updatePlayerProfile =
  onCall({ region: REGION }, async (request) => {
    const uid = requireAuth(request);
    const displayName = request.data?.displayName;
    const avatarId = request.data?.avatarId;

    if (
      displayName !== undefined &&
      (
        typeof displayName !== 'string' ||
        displayName.trim().length < 2 ||
        displayName.trim().length > 24
      )
    ) {
      throw new HttpsError(
        'invalid-argument',
        'Display name must be 2–24 characters.'
      );
    }

    if (
      avatarId !== undefined &&
      (
        typeof avatarId !== 'string' ||
        !/^(default|avatar_(0[0-9]|[1-9][0-9]))$/.test(avatarId)
      )
    ) {
      throw new HttpsError(
        'invalid-argument',
        'Invalid avatar ID.'
      );
    }

    const pRef = playerRef(uid);

    return db.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(pRef);
      const isNew = !snapshot.exists;

      const current = isNew
        ? buildDefaultPlayer(
            uid,
            request.auth.token.email || null
          )
        : snapshot.data();

      const patch = {};

      if (displayName !== undefined) {
        patch.displayName = displayName.trim();
      }

      if (avatarId !== undefined) {
        patch.avatarId = avatarId;
      }

      const nextPlayer = { ...current, ...patch };

      if (isNew) {
        transaction.create(pRef, nextPlayer);
      } else if (Object.keys(patch).length > 0) {
        transaction.update(pRef, {
          ...patch,
          updatedAt: FieldValue.serverTimestamp()
        });
      }

      addPublicRankingWrites(transaction, uid, nextPlayer);

      if (isNew) {
        queueAchievementEvent(transaction, uid, 'site_login', {
          eventId: `site-login-${uid}`,
          amount: 1,
          value: 1
        });
      }

      if (
        displayName !== undefined &&
        displayName.trim() !== (current.displayName || 'Player')
      ) {
        const nameHash = crypto.createHash('sha256')
          .update(displayName.trim())
          .digest('hex')
          .slice(0, 24);

        queueAchievementEvent(transaction, uid, 'display_name_set', {
          eventId: `display-name-${uid}-${nameHash}`,
          amount: 1,
          value: 1
        });
      }

      if (
        avatarId !== undefined &&
        avatarId !== (current.avatarId || 'default')
      ) {
        queueAchievementEvent(transaction, uid, 'avatar_equipped', {
          eventId: `avatar-equipped-${uid}-${avatarId}`,
          amount: 1,
          value: 1
        });
      }

      queueAchievementEvent(transaction, uid, 'profile_completed', {
        eventId: `profile-completed-${uid}`,
        amount: 1,
        value: 1
      });

      return {
        success: true,
        created: isNew,
        displayName: nextPlayer.displayName,
        avatarId: nextPlayer.avatarId
      };
    });
  });

// ------------------------------------
// DAILY CHECK-IN
// ------------------------------------

exports.dailyCheckIn =
  onCall({ region: REGION }, async (request) => {
    const uid = requireAuth(request);
    const pRef = playerRef(uid);

    return db.runTransaction(async (transaction) => {
      const snapshot = await transaction.get(pRef);

      if (!snapshot.exists) {
        throw new HttpsError(
          'failed-precondition',
          'Player profile is missing.'
        );
      }

      const player = snapshot.data();
      const today = egyptDate();
      const previousDate = player.lastCheckInDate || null;

      if (previousDate === today) {
        return {
          success: true,
          alreadyCheckedIn: true,
          date: today,
          streak: player.attendanceStreak || 0,
          coinsAwarded: 0,
          weeklyBonusAwarded: false
        };
      }

      const difference = previousDate
        ? dayDifference(previousDate, today)
        : null;

      const streak = difference === 1
        ? (Number(player.attendanceStreak) || 0) + 1
        : 1;

      const weeklyBonusAwarded = streak % 7 === 0;

      const baseCoins = DAILY_COINS +
        (weeklyBonusAwarded ? WEEKLY_STREAK_BONUS : 0);

      const coinsAwarded = grantCoinsInTransaction(
        player,
        baseCoins
      );

      transaction.update(pRef, {
        coins: (Number(player.coins) || 0) + coinsAwarded,
        attendanceStreak: streak,
        lastCheckInDate: today,
        updatedAt: FieldValue.serverTimestamp()
      });

      queueAchievementEvent(transaction, uid, 'daily_checkin', {
        eventId: `daily-checkin-${today}`,
        amount: 1,
        value: 1
      });

      queueAchievementEvent(transaction, uid, 'attendance_streak', {
        eventId: `attendance-streak-${today}`,
        amount: 1,
        value: streak
      });

      queueAchievementEvent(transaction, uid, 'coins_earned', {
        eventId: `checkin-coins-${today}`,
        amount: coinsAwarded,
        value: coinsAwarded
      });

      return {
        success: true,
        alreadyCheckedIn: false,
        date: today,
        streak,
        baseCoins,
        coinsAwarded,
        weeklyBonusAwarded
      };
    });
  });

// ------------------------------------
// PLAY SESSION SYSTEM
// ------------------------------------

// Starts a server-timestamped activity session.
// Heartbeats measure reported activity intervals only.
// They do NOT prove that gameplay actually occurred.

exports.startPlaySession =
  onCall({ region: REGION }, async (request) => {
    const uid = requireAuth(request);
    const sessionId = crypto.randomBytes(16).toString('hex');
    const now = Date.now();

    const pRef = playerRef(uid);
    const newSessionRef = playSessionRef(uid, sessionId);

    return db.runTransaction(async (transaction) => {
      const playerSnapshot = await transaction.get(pRef);

      if (!playerSnapshot.exists) {
        throw new HttpsError(
          'failed-precondition',
          'Player profile is missing.'
        );
      }

      const player = playerSnapshot.data();
      const activeId = player.activePlaySessionId || null;

      if (activeId) {
        const oldSessionRef = playSessionRef(uid, activeId);
        const oldSessionSnapshot =
          await transaction.get(oldSessionRef);

        if (
          oldSessionSnapshot.exists &&
          oldSessionSnapshot.data().status === 'active'
        ) {
          const oldSession = oldSessionSnapshot.data();
          const lastHeartbeat =
            oldSession.lastHeartbeatAt?.toMillis?.() || 0;

          if (now - lastHeartbeat <= PLAY_SESSION_TIMEOUT_MS) {
            throw new HttpsError(
              'failed-precondition',
              'An active play session already exists.'
            );
          }

          transaction.update(oldSessionRef, {
            status: 'expired',
            endedAt: Timestamp.fromMillis(now)
          });
        }
      }

      transaction.create(newSessionRef, {
        uid,
        status: 'active',
        activeSeconds: 0,
        startedAt: Timestamp.fromMillis(now),
        lastHeartbeatAt: Timestamp.fromMillis(now)
      });

      transaction.update(pRef, {
        activePlaySessionId: sessionId,
        updatedAt: FieldValue.serverTimestamp()
      });

      return {
        success: true,
        sessionId
      };
    });
  });

// Sends a heartbeat approximately once every 60 seconds.
exports.heartbeatPlaySession =
  onCall({ region: REGION }, async (request) => {
    const uid = requireAuth(request);
    const sessionId = request.data?.sessionId;

    if (
      typeof sessionId !== 'string' ||
      !/^[a-f0-9]{32}$/.test(sessionId)
    ) {
      throw new HttpsError(
        'invalid-argument',
        'Invalid session ID.'
      );
    }

    const pRef = playerRef(uid);
    const sRef = playSessionRef(uid, sessionId);
    const now = Date.now();

    return db.runTransaction(async (transaction) => {
      const playerSnapshot = await transaction.get(pRef);
      const sessionSnapshot = await transaction.get(sRef);

      if (!playerSnapshot.exists || !sessionSnapshot.exists) {
        throw new HttpsError(
          'not-found',
          'Play session not found.'
        );
      }

      const player = playerSnapshot.data();
      const session = sessionSnapshot.data();

      if (
        player.activePlaySessionId !== sessionId ||
        session.status !== 'active'
      ) {
        throw new HttpsError(
          'failed-precondition',
          'This play session is no longer active.'
        );
      }

      const lastHeartbeat =
        session.lastHeartbeatAt?.toMillis?.() || 0;

      const elapsedMs = now - lastHeartbeat;

      if (
        elapsedMs > PLAY_SESSION_TIMEOUT_MS ||
        elapsedMs < 0
      ) {
        transaction.update(sRef, {
          status: 'expired',
          endedAt: Timestamp.fromMillis(now)
        });

        transaction.update(pRef, {
          activePlaySessionId: FieldValue.delete(),
          updatedAt: FieldValue.serverTimestamp()
        });

        return {
          success: false,
          expired: true,
          addedSeconds: 0
        };
      }

      if (elapsedMs < PLAY_HEARTBEAT_MIN_INTERVAL_MS) {
        return {
          success: true,
          addedSeconds: 0,
          nextHeartbeatAfterSeconds: 45
        };
      }

      const addedSeconds = Math.min(
        PLAY_HEARTBEAT_MAX_SECONDS,
        Math.floor(elapsedMs / 1000)
      );

      transaction.update(sRef, {
        activeSeconds:
          (Number(session.activeSeconds) || 0) + addedSeconds,
        lastHeartbeatAt: Timestamp.fromMillis(now)
      });

      return {
        success: true,
        addedSeconds
      };
    });
  });

// Ends a session and saves completed 10-minute activity intervals.
exports.endPlaySession =
  onCall({ region: REGION }, async (request) => {
    const uid = requireAuth(request);
    const sessionId = request.data?.sessionId;

    if (
      typeof sessionId !== 'string' ||
      !/^[a-f0-9]{32}$/.test(sessionId)
    ) {
      throw new HttpsError(
        'invalid-argument',
        'Invalid session ID.'
      );
    }

    const pRef = playerRef(uid);
    const sRef = playSessionRef(uid, sessionId);
    const now = Date.now();

    return db.runTransaction(async (transaction) => {
      const playerSnapshot = await transaction.get(pRef);
      const sessionSnapshot = await transaction.get(sRef);

      if (!playerSnapshot.exists || !sessionSnapshot.exists) {
        throw new HttpsError(
          'not-found',
          'Play session not found.'
        );
      }

      const player = playerSnapshot.data();
      const session = sessionSnapshot.data();

      if (session.status === 'ended') {
        return {
          success: true,
          alreadyEnded: true,
          activeSeconds: session.activeSeconds || 0
        };
      }

      if (session.status !== 'active') {
        return {
          success: false,
          expired: true
        };
      }

      if (player.activePlaySessionId !== sessionId) {
        throw new HttpsError(
          'failed-precondition',
          'This is not the active play session.'
        );
      }

      const lastHeartbeat =
        session.lastHeartbeatAt?.toMillis?.() || 0;

      const elapsedMs = now - lastHeartbeat;

      let finalSeconds = 0;

      if (
        elapsedMs >= 0 &&
        elapsedMs <= PLAY_SESSION_TIMEOUT_MS
      ) {
        finalSeconds = Math.min(
          PLAY_HEARTBEAT_MAX_SECONDS,
          Math.floor(elapsedMs / 1000)
        );
      }

      const sessionSeconds =
        (Number(session.activeSeconds) || 0) + finalSeconds;

      const previousRemainder = Math.max(
        0,
        Number(player.playTimeRemainderSeconds) || 0
      );

      const combinedSeconds =
        previousRemainder + sessionSeconds;

      const completedIntervals =
        Math.floor(combinedSeconds / PLAY_INTERVAL_SECONDS);

      const remainingSeconds =
        combinedSeconds % PLAY_INTERVAL_SECONDS;

      transaction.update(sRef, {
        status: 'ended',
        activeSeconds: sessionSeconds,
        completedIntervals,
        endedAt: Timestamp.fromMillis(now)
      });

      transaction.update(pRef, {
        activePlaySessionId: FieldValue.delete(),

        totalPlayActivitySeconds:
          (Number(player.totalPlayActivitySeconds) || 0) +
          sessionSeconds,

        playTimeRemainderSeconds: remainingSeconds,

        playTimeIntervalsPending:
          (Number(player.playTimeIntervalsPending) || 0) +
          completedIntervals,

        updatedAt: FieldValue.serverTimestamp()
      });

      return {
        success: true,
        activeSeconds: sessionSeconds,
        completedIntervals,
        remainingSeconds
      };
    });
  });

// ------------------------------------
// ACHIEVEMENT ENGINE
// ------------------------------------

// This function is internal. There is no callable endpoint
// that lets a client submit arbitrary achievement events.
//
// Metric rules:
// count = add event amount
// sum   = add event amount
// max   = retain the highest value

async function awardAchievementEvent(
  uid,
  eventName,
  payload = {}
) {
  const eventId = String(payload.eventId || '');

  if (!/^[A-Za-z0-9_-]{1,180}$/.test(eventId)) {
    throw new HttpsError(
      'invalid-argument',
      'Invalid achievement event ID.'
    );
  }

  const candidates = BASE_ACHIEVEMENTS.filter(
    (a) =>
      a.condition &&
      a.condition.event === eventName &&
      a.status === 'server_supported'
  );

  const receipt = achievementReceiptRef(uid, eventId);
  const pRef = playerRef(uid);

  const result = await db.runTransaction(
    async (transaction) => {
      const [receiptSnap, playerSnap] =
        await Promise.all([
          transaction.get(receipt),
          transaction.get(pRef)
        ]);

      if (receiptSnap.exists) {
        return {
          duplicate: true,
          unlocked: 0,
          completed: playerSnap.exists
            ? playerSnap.data().achievementsCompleted || 0
            : 0,
          level: playerSnap.exists
            ? playerSnap.data().level || 1
            : 1
        };
      }

      if (!playerSnap.exists) {
        throw new HttpsError(
          'failed-precondition',
          'Player profile is missing.'
        );
      }

      const player = playerSnap.data();

      const refs = candidates.map((a) => ({
        achievement: a,
        progressRef: achievementProgressRef(uid, a.id),
        earnedRef: playerAchievementRef(uid, a.id)
      }));

      const snapshots = await Promise.all(
        refs.flatMap((x) => [
          transaction.get(x.progressRef),
          transaction.get(x.earnedRef)
        ])
      );

      const secretRef =
        playerAchievementRef(
          uid,
          SECRET_ACHIEVEMENT.id
        );

      const secretSnap =
        await transaction.get(secretRef);

      let unlocked = 0;
      let xpReward = 0;
      let coinReward = 0;

      const progressWrites = [];

      for (let i = 0; i < refs.length; i++) {
        const item = refs[i];

        const progressSnap = snapshots[i * 2];
        const earnedSnap = snapshots[i * 2 + 1];

        if (earnedSnap.exists) {
          continue;
        }

        const condition =
          item.achievement.condition;

        const oldValue = progressSnap.exists
          ? Number(progressSnap.data().progress || 0)
          : 0;

        const amount =
          Number.isFinite(payload.amount)
            ? Math.max(0, payload.amount)
            : 1;

        const value =
          Number.isFinite(payload.value)
            ? Math.max(0, payload.value)
            : amount;

        let nextValue = oldValue;

        if (condition.metric === 'max') {
          nextValue = Math.max(oldValue, value);
        } else if (
          condition.metric === 'sum' ||
          condition.metric === 'count'
        ) {
          nextValue = oldValue + amount;
        } else {
          continue;
        }

        const isUnlocked =
          nextValue >= condition.target;

        progressWrites.push({
          ref: item.progressRef,
          achievement: item.achievement,
          progress: nextValue,
          isUnlocked,
          earnedRef: item.earnedRef
        });

        if (isUnlocked) {
          unlocked++;

          xpReward += Number(
            item.achievement.reward?.xp || 0
          );

          coinReward += Number(
            item.achievement.reward?.coins || 0
          );
        }
      }

      const oldCompleted =
        Number(player.achievementsCompleted || 0);

      const newCompleted =
        Math.min(150, oldCompleted + unlocked);

      const secretUnlocked =
        !secretSnap.exists && newCompleted >= 150;

      if (secretUnlocked) {
        coinReward += Number(
          SECRET_ACHIEVEMENT.reward?.coins || 0
        );
      }

      // All Firestore reads are complete.
      // Writes begin here.

      for (const item of progressWrites) {
        transaction.set(
          item.ref,
          {
            achievementId: item.achievement.id,
            progress: item.progress,
            target: item.achievement.condition.target,
            completed: item.isUnlocked,
            updatedAt: FieldValue.serverTimestamp()
          },
          { merge: true }
        );

        if (item.isUnlocked) {
          transaction.create(
            item.earnedRef,
            {
              achievementId: item.achievement.id,
              title: item.achievement.title,
              rarity: item.achievement.rarity,
              category: item.achievement.category,
              reward: item.achievement.reward,
              completedAt: FieldValue.serverTimestamp()
            }
          );
        }
      }

      let xpResult = {
        level: player.level || 1,
        levelsGained: 0,
        awardedXp: 0
      };

      if (
        xpReward > 0 &&
        (player.level || 1) < MAX_LEVEL
      ) {
        xpResult = grantXpInTransaction(
          transaction,
          uid,
          player,
          xpReward
        );
      }

      const actualCoins =
        grantCoinsInTransaction(player, coinReward);

      transaction.update(
        pRef,
        {
          coins: (player.coins || 0) + actualCoins,
          achievementsCompleted: newCompleted,

          secretAchievementUnlocked:
            secretUnlocked ||
            player.secretAchievementUnlocked === true,

          ...(secretUnlocked
            ? {
                title: SECRET_ACHIEVEMENT.reward.title,
                exclusiveFrame:
                  SECRET_ACHIEVEMENT.reward.exclusiveFrame
              }
            : {}),

          updatedAt: FieldValue.serverTimestamp()
        }
      );

      if (unlocked > 0 || secretUnlocked) {
        addPublicRankingWrites(
          transaction,
          uid,
          player,
          {
            level: xpResult.level,
            totalXp:
              (player.totalXp || 0) +
              (xpResult.awardedXp || 0),
            achievementsCompleted: newCompleted
          }
        );
      }

      if (
        unlocked > 0 &&
        eventName !== 'achievements_completed'
      ) {
        queueAchievementEvent(
          transaction,
          uid,
          'achievements_completed',
          {
            eventId: derivedEventId('meta', eventId),
            amount: unlocked,
            value: unlocked
          }
        );
      }

      if (
        (xpResult.levelsGained || 0) > 0 &&
        eventName !== 'player_level'
      ) {
        queueAchievementEvent(
          transaction,
          uid,
          'player_level',
          {
            eventId: derivedEventId('level', eventId),
            amount: 1,
            value: xpResult.level
          }
        );
      }

      transaction.create(
        receipt,
        {
          event: eventName,
          eventId,
          unlockedCount: unlocked,
          createdAt: FieldValue.serverTimestamp()
        }
      );

      return {
        duplicate: false,
        unlocked,
        secretUnlocked,
        achievementsCompleted: newCompleted,
        xpReward: xpResult.awardedXp || 0,
        coinReward: actualCoins,
        level: xpResult.level,
        levelsGained: xpResult.levelsGained || 0
      };
    }
  );

  return result;
}

// ------------------------------------
// PROCESS ACHIEVEMENT EVENT QUEUE
// ------------------------------------

exports.processAchievementEventQueue =
  onDocumentCreated(
    {
      document: 'achievementEventQueue/{eventKey}',
      region: REGION,
      retry: true
    },
    async (event) => {
      const snapshot = event.data;

      if (!snapshot) return;

      const queued = snapshot.data();

      if (
        !queued ||
        typeof queued.uid !== 'string' ||
        typeof queued.eventName !== 'string' ||
        !queued.payload ||
        typeof queued.payload !== 'object'
      ) {
        // Keep malformed records for manual inspection.
        return;
      }

      await awardAchievementEvent(
        queued.uid,
        queued.eventName,
        queued.payload
      );

      await snapshot.ref.delete();
    }
  );

// ------------------------------------
// ADMIN: GRANT XP
// ------------------------------------

exports.adminGrantXp =
  onCall({ region: REGION }, async (request) => {
    const adminUid = requireAuth(request);

    await verifyAdmin(adminUid);

    const uid = String(request.data?.uid || '');

    if (!/^[A-Za-z0-9_-]{10,128}$/.test(uid)) {
      throw new HttpsError(
        'invalid-argument',
        'Invalid player UID.'
      );
    }

    const amount = safeInteger(
      request.data?.amount,
      1,
      10000,
      'XP amount'
    );

    const grantEventId =
      `admin-level-${crypto.randomBytes(12).toString('hex')}`;

    const result = await db.runTransaction(
      async (transaction) => {
        const snapshot =
          await transaction.get(playerRef(uid));

        if (!snapshot.exists) {
          throw new HttpsError(
            'not-found',
            'Player not found.'
          );
        }

        const grantResult = grantXpInTransaction(
          transaction,
          uid,
          snapshot.data(),
          amount
        );

        if (grantResult.levelsGained > 0) {
          queueAchievementEvent(
            transaction,
            uid,
            'player_level',
            {
              eventId: grantEventId,
              amount: 1,
              value: grantResult.level
            }
          );
        }

        return grantResult;
      }
    );

    return {
      success: true,
      ...result
    };
  });

// ------------------------------------
// ACTIVATE STORED BOOSTS
// ------------------------------------

async function activateBoost(
  uid,
  boostId,
  expectedType
) {
  if (
    typeof boostId !== 'string' ||
    !/^[A-Za-z0-9_-]{1,150}$/.test(boostId)
  ) {
    throw new HttpsError(
      'invalid-argument',
      'Invalid boost ID.'
    );
  }

  const pRef = playerRef(uid);
  const itemRef = inventoryRef(uid).doc(boostId);

  const result = await db.runTransaction(
    async (transaction) => {
      const [playerSnap, itemSnap] =
        await Promise.all([
          transaction.get(pRef),
          transaction.get(itemRef)
        ]);

      if (!playerSnap.exists || !itemSnap.exists) {
        throw new HttpsError(
          'not-found',
          'Player or boost not found.'
        );
      }

      const player = playerSnap.data();
      const item = itemSnap.data();

      if (
        item.type !== expectedType ||
        item.status !== 'stored'
      ) {
        throw new HttpsError(
          'failed-precondition',
          'This boost is not available.'
        );
      }

      const activeKey =
        expectedType === 'xp_boost'
          ? 'activeXpBoost'
          : 'activeCoinsBoost';

      if (activeBoost(player[activeKey])) {
        throw new HttpsError(
          'failed-precondition',
          'A boost of this type is already active.'
        );
      }

      if (
        item.multiplier !== 2 ||
        (
          expectedType === 'xp_boost' &&
          (player.level || 1) >= MAX_LEVEL
        )
      ) {
        throw new HttpsError(
          'failed-precondition',
          'This boost cannot be activated.'
        );
      }

      const durationMinutes =
        Number(
          item.durationMinutes ||
          Number(item.durationHours || 1) * 60
        );

      if (
        !Number.isInteger(durationMinutes) ||
        durationMinutes < 1 ||
        durationMinutes > 1440
      ) {
        throw new HttpsError(
          'failed-precondition',
          'Invalid boost duration.'
        );
      }

      const now = Date.now();

      const activatedAt =
        Timestamp.fromMillis(now);

      const expiresAt =
        Timestamp.fromMillis(
          now + durationMinutes * 60000
        );

      transaction.update(
        itemRef,
        {
          status: 'used',
          activatedAt,
          expiresAt
        }
      );

      transaction.update(
        pRef,
        {
          [activeKey]: {
            multiplier: 2,
            activatedAt,
            expiresAt
          },
          updatedAt: FieldValue.serverTimestamp()
        }
      );

      if (expectedType === 'xp_boost') {
        queueAchievementEvent(
          transaction,
          uid,
          'xp_boost_activated',
          {
            eventId: `boost-${boostId}`,
            amount: 1,
            value: 1
          }
        );
      }

      return {
        success: true,
        type: expectedType,
        multiplier: 2,
        durationMinutes,
        expiresAt: expiresAt.toDate().toISOString()
      };
    }
  );

  return result;
}

exports.activateXpBoost =
  onCall({ region: REGION }, async (request) => {
    const uid = requireAuth(request);

    return activateBoost(
      uid,
      request.data?.boostId,
      'xp_boost'
    );
  });

exports.activateCoinsBoost =
  onCall({ region: REGION }, async (request) => {
    const uid = requireAuth(request);

    return activateBoost(
      uid,
      request.data?.boostId,
      'coins_boost'
    );
  });

// ------------------------------------
// ADMIN: CREATE ONE-TIME REDEEM CODE
// ------------------------------------

exports.adminCreateRedeemCode =
  onCall({ region: REGION }, async (request) => {
    const adminUid = requireAuth(request);

    await verifyAdmin(adminUid);

    const type = request.data?.type;

    if (
      !['coins', 'xp_boost', 'coins_boost'].includes(type)
    ) {
      throw new HttpsError(
        'invalid-argument',
        'Invalid code type.'
      );
    }

    let reward;

    if (type === 'coins') {
      reward = {
        amount: safeInteger(
          request.data?.amount,
          1,
          5000,
          'coin amount'
        )
      };

      if (!ALLOWED_COIN_REWARDS.includes(reward.amount)) {
        throw new HttpsError(
          'invalid-argument',
          'Unsupported coin amount.'
        );
      }
    } else {
      reward = {
        multiplier: 2,
        durationHours: safeInteger(
          request.data?.durationHours,
          1,
          24,
          'boost duration'
        )
      };
    }

    const code =
      `IMG-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;

    const hash =
      crypto.createHash('sha256')
        .update(code)
        .digest('hex');

    const codeRef =
      db.collection('redeemCodes').doc(hash);

    const logRef =
      db.collection('adminLogs').doc();

    await db.runTransaction(
      async (transaction) => {
        transaction.create(
          codeRef,
          {
            type,
            ...reward,
            used: false,
            usedBy: null,
            createdBy: adminUid,
            createdAt: FieldValue.serverTimestamp()
          }
        );

        transaction.create(
          logRef,
          {
            adminUid,
            action: 'create_redeem_code',
            rewardType: type,
            createdAt: FieldValue.serverTimestamp()
          }
        );
      }
    );

    return {
      success: true,
      code,
      type,
      ...reward
    };
  });

// ------------------------------------
// PLAYER: REDEEM ONE-TIME CODE
// ------------------------------------

exports.redeemStoreCode =
  onCall({ region: REGION }, async (request) => {
    const uid = requireAuth(request);
    const rawCode = request.data?.code;

    if (
      typeof rawCode !== 'string' ||
      rawCode.trim().length < 8 ||
      rawCode.trim().length > 40
    ) {
      throw new HttpsError('invalid-argument', 'Invalid code.');
    }

    const normalizedCode = rawCode.trim().toUpperCase();
    const hash = crypto.createHash('sha256')
      .update(normalizedCode)
      .digest('hex');

    const codeRef = db.collection('redeemCodes').doc(hash);
    const pRef = playerRef(uid);

    const transactionRef = db.collection('transactions')
      .doc(uid)
      .collection('items')
      .doc(`redeem-${hash}`);

    const result = await db.runTransaction(async (transaction) => {
      const [codeSnap, playerSnap] = await Promise.all([
        transaction.get(codeRef),
        transaction.get(pRef)
      ]);

      if (!codeSnap.exists) {
        throw new HttpsError('not-found', 'Code not found.');
      }

      if (!playerSnap.exists) {
        throw new HttpsError(
          'failed-precondition',
          'Player profile is missing.'
        );
      }

      const code = codeSnap.data();

      if (code.used) {
        throw new HttpsError(
          'already-exists',
          'This code has already been redeemed.'
        );
      }

      const player = playerSnap.data();
      const now = FieldValue.serverTimestamp();

      let actualAmount = null;

      if (code.type === 'coins') {
        if (!ALLOWED_COIN_REWARDS.includes(code.amount)) {
          throw new HttpsError(
            'failed-precondition',
            'Invalid code reward.'
          );
        }

        actualAmount = grantCoinsInTransaction(player, code.amount);

        transaction.update(pRef, {
          coins: (player.coins || 0) + actualAmount,
          updatedAt: now
        });

        transaction.create(transactionRef, {
          type: 'redeem_code',
          amount: actualAmount,
          createdAt: now
        });
      } else if (
        code.type === 'xp_boost' ||
        code.type === 'coins_boost'
      ) {
        if (
          code.multiplier !== 2 ||
          !Number.isInteger(code.durationHours) ||
          code.durationHours < 1 ||
          code.durationHours > 24
        ) {
          throw new HttpsError(
            'failed-precondition',
            'Invalid boost code reward.'
          );
        }

        const itemRef = inventoryRef(uid).doc(`code-${hash}`);

        transaction.create(itemRef, {
          type: code.type,
          multiplier: 2,
          durationHours: code.durationHours,
          durationMinutes: code.durationHours * 60,
          status: 'stored',
          source: 'redeem_code',
          createdAt: now
        });

        transaction.create(transactionRef, {
          type: 'redeem_code',
          rewardType: code.type,
          durationHours: code.durationHours,
          createdAt: now
        });
      } else {
        throw new HttpsError(
          'failed-precondition',
          'Unsupported code reward.'
        );
      }

      transaction.update(codeRef, {
        used: true,
        usedBy: uid,
        usedAt: now
      });

      if (code.type === 'coins' && actualAmount > 0) {
        queueAchievementEvent(
          transaction,
          uid,
          'coins_earned',
          {
            eventId: `redeem-coins-${hash}`,
            amount: actualAmount,
            value: actualAmount
          }
        );
      }

      return {
        success: true,
        rewardType: code.type,
        amount: code.type === 'coins' ? code.amount : null,
        actualAmount
      };
    });

    return result;
  });

// ------------------------------------
// GET ACHIEVEMENT CATALOG
// ------------------------------------

exports.getAchievementCatalog =
  onCall({ region: REGION }, async (request) => {
    requireAuth(request);

    return {
      schemaVersion: catalog.schemaVersion,
      baseAchievementCount: catalog.baseAchievementCount,
      secretAchievementCount: catalog.secretAchievementCount,
      rarityDistribution: catalog.rarityDistribution,

      achievements: BASE_ACHIEVEMENTS.map((a) => ({
        id: a.id,
        title: a.title,
        description: a.description,
        category: a.category,
        rarity: a.rarity,
        scope: a.scope,
        condition: a.condition,
        reward: a.reward,
        status: a.status
      }))
    };
  });
