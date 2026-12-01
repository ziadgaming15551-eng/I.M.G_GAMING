'use strict';

// I.M.G GAMING - Supabase Configuration
// Public publishable key only. Never put a service_role key here.

(function () {
    if (!window.supabase || typeof window.supabase.createClient !== 'function') {
        console.error('[IMG] Supabase SDK is not loaded.');
        return;
    }

    const SUPABASE_URL = 'https://sztlhnulzpmsrypxegpw.supabase.co';

    const SUPABASE_PUBLISHABLE_KEY =
        'sb_publishable_e0Iuy09m08yQcL9suFIpWw_O6tajeds';

    window.IMG_SUPABASE = window.supabase.createClient(
        SUPABASE_URL,
        SUPABASE_PUBLISHABLE_KEY,
        {
            auth: {
                persistSession: false,
                autoRefreshToken: false,
                detectSessionInUrl: false
            },
            global: {
                headers: {
                    'X-Client-Info': 'img-gaming-web'
                }
            }
        }
    );

    console.info('[IMG] Supabase client initialized.');
})();
