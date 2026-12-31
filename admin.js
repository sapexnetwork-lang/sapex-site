// ============================================================
// SaPEX_NEXUS — admin.js
// Admin Control Center engine. Talks ONLY to Supabase using the
// public anon key (same as the main site) — the admins-only data
// is protected by Postgres RLS + SECURITY DEFINER functions, not
// by hiding a secret key in this file. Never paste a service_role
// key into this file.
// ============================================================

const SUPABASE_URL = 'https://qdigrvhwvnrjznqkjltn.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_vN8drh5iobJ2-mWmjk0joA_eRBQJVJa';

let sb = null;
let currentAdminRole = null;   // 'admin' | 'super_admin'
let currentAdminEmail = null;
let trafficChart = null;
let planChart = null;
let analyticsRangeState = {
    country:  { mode: '30d', start: null, end: null },
    channels: { mode: '30d', start: null, end: null },
    utm:      { mode: '30d', start: null, end: null },
    deviceOs: { mode: '30d', start: null, end: null },
    heatmap:  { mode: '30d', start: null, end: null }
};
let _rangeModalTarget = null;
let channelsChart = null;
let usersPage = 0;
const USERS_PER_PAGE = 20;

function initSb() {
    sb = supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
    return sb;
}

async function logAction(action, target, details = {}) {
    try {
        await sb.from('audit_log').insert({ actor_email: currentAdminEmail, action, target, details });
    } catch (e) { /* logging must never break the actual action */ }
}

// ============================================================
// AUTH GATE
// ============================================================
async function bootAdmin() {
    initSb();

    document.getElementById('gate-signin-btn').addEventListener('click', signIn);
    document.getElementById('signout-btn').addEventListener('click', () => sb.auth.signOut().then(() => location.reload()));

    const { data: { session } } = await sb.auth.getSession();
    await handleSession(session);

    sb.auth.onAuthStateChange((_event, session) => handleSession(session));
}

async function signIn() {
    document.getElementById('gate-status').textContent = 'Redirecting to Google...';
    const { error } = await sb.auth.signInWithOAuth({
        provider: 'google',
        options: { redirectTo: window.location.origin + window.location.pathname }
    });
    if (error) document.getElementById('gate-status').textContent = 'Sign-in failed. Try again.';
}

async function handleSession(session) {
    if (!session || !session.user) {
        document.getElementById('gate-screen').style.display = 'flex';
        document.getElementById('mfa-screen').style.display = 'none';
        document.getElementById('admin-app').style.display = 'none';
        return;
    }

    const email = session.user.email;
    document.getElementById('gate-status').textContent = 'Checking admin access...';

    const { data, error } = await sb.from('admins').select('role').eq('email', email).maybeSingle();

    if (error || !data) {
        document.getElementById('gate-status').textContent =
            `❌ ${email} is not authorized for admin access.`;
        document.getElementById('gate-screen').style.display = 'flex';
        document.getElementById('mfa-screen').style.display = 'none';
        document.getElementById('admin-app').style.display = 'none';
        return;
    }

    currentAdminEmail = email;
    currentAdminRole = data.role;

    // 🔐 Require Google Authenticator (TOTP) before granting admin access
    const passedMfa = await enforceMfa();
    if (!passedMfa) return; // mfa-screen is now visible, waiting on user input

    grantAdminAccess(email, data.role);
}

function grantAdminAccess(email, role) {
    document.getElementById('gate-screen').style.display = 'none';
    document.getElementById('mfa-screen').style.display = 'none';
    document.getElementById('admin-app').style.display = 'flex';

    document.getElementById('admin-email-label').textContent = email;
    document.getElementById('admin-role-label').textContent = role.replace('_', ' ');
    document.getElementById('admin-avatar').textContent = email[0].toUpperCase();

    if (role === 'super_admin') {
        document.getElementById('nav-admins').style.display = 'flex';
    }

    initAdminNav();
    loadOverviewTab();
    loadTopPagesAndReferrers();
    loadUsersTab();
    loadAdsTab();
    loadPredictionsTab();
    loadAnalyticsTab();
    loadAnnouncementTab();     // 🩹 was defined but never called — Save button had no handler bound
    initRedeemCodesTab();      // 🎟️ NEW
    loadBlogTab();
    loadConflictMapTab();      // 🗺️ NEW — territory zones / casualty reports editor
    loadBotDataTab();          // 🗄️ NEW — hide/delete/edit items of the bot data that lives on the VPS
    loadCommentsTab();         // 💬 NEW — approve / feature / delete rating comments
    loadRevenueTab();          // 💰 NEW — subscribers + real income (admin grants kept separate)
    if (role === 'super_admin') loadAdminsTab();

    refreshLiveVisitorCount();
    setInterval(() => { if (!document.hidden) refreshLiveVisitorCount(); }, 60000);   // was 20 s (egress)

    loadLiveVisitorsDetail();
    setInterval(() => { if (!document.hidden) loadLiveVisitorsDetail(); }, 60000);   // was 20 s (egress)

    document.getElementById('reset-2fa-btn').onclick = async () => {
        if (!confirm('This signs you out and forces a fresh QR scan next login. Continue?')) return;
        const { data: factorsData } = await sb.auth.mfa.listFactors();
        const verified = (factorsData?.totp || []).find(f => f.status === 'verified');
        if (verified) await sb.auth.mfa.unenroll({ factorId: verified.id });
        await sb.auth.signOut();
        location.reload();
    };
}

// ============================================================
// MFA (Google Authenticator / TOTP)
// ============================================================
let _mfaFactorId = null;

async function enforceMfa() {
    const { data: aal } = await sb.auth.mfa.getAuthenticatorAssuranceLevel();
    if (aal.currentLevel === 'aal2') return true; // already verified this session

    const { data: factorsData } = await sb.auth.mfa.listFactors();
    const verifiedTotp = (factorsData?.totp || []).find(f => f.status === 'verified');

    document.getElementById('gate-screen').style.display = 'none';
    document.getElementById('mfa-screen').style.display = 'flex';
    document.getElementById('mfa-verify-btn').onclick = submitMfaCode;
    document.getElementById('mfa-signout-btn').onclick = () => sb.auth.signOut().then(() => location.reload());

    if (verifiedTotp) {
        _mfaFactorId = verifiedTotp.id;
        document.getElementById('mfa-instructions').textContent = 'Enter the 6-digit code from Google Authenticator.';
        document.getElementById('mfa-enroll-view').style.display = 'none';
    } else {
        const { data: enrollData, error: enrollErr } = await sb.auth.mfa.enroll({ factorType: 'totp', friendlyName: 'SaPEX Admin' });
        if (enrollErr) {
            document.getElementById('mfa-status').textContent = '❌ Could not start 2FA setup: ' + enrollErr.message;
            return false;
        }
        _mfaFactorId = enrollData.id;
        document.getElementById('mfa-instructions').textContent = 'Scan this with Google Authenticator, then enter the code it shows.';
        document.getElementById('mfa-qr-img').src = enrollData.totp.qr_code;
        document.getElementById('mfa-secret-text').textContent = enrollData.totp.secret;
        document.getElementById('mfa-enroll-view').style.display = 'block';
    }
    return false;
}

async function submitMfaCode() {
    const code = document.getElementById('mfa-code-input').value.trim();
    const statusEl = document.getElementById('mfa-status');
    if (!/^\d{6}$/.test(code)) { statusEl.textContent = 'Enter the 6-digit code.'; return; }

    statusEl.textContent = 'Verifying...';
    const { error } = await sb.auth.mfa.challengeAndVerify({ factorId: _mfaFactorId, code });

    if (error) {
        statusEl.textContent = '❌ Incorrect code. Try again.';
        document.getElementById('mfa-code-input').value = '';
        return;
    }
    statusEl.textContent = '✅ Verified.';
    grantAdminAccess(currentAdminEmail, currentAdminRole);
}

// ============================================================
// NAVIGATION
// ============================================================
function initAdminNav() {
    document.querySelectorAll('.admin-nav .nav-item').forEach(item => {
        item.addEventListener('click', (e) => {
            e.preventDefault();
            const tab = item.dataset.tab;
            document.querySelectorAll('.admin-nav .nav-item').forEach(i => i.classList.remove('active'));
            item.classList.add('active');
            document.querySelectorAll('.admin-tab').forEach(t => t.classList.remove('active'));
            document.getElementById('tab-' + tab).classList.add('active');
        });
    });
}

// ============================================================
// OVERVIEW TAB
// ============================================================
async function loadOverviewTab() {
    const { data: summary } = await sb.rpc('get_traffic_summary').single();
    const { data: userStats } = await sb.rpc('get_user_stats').single();

    renderTrafficStatGrid(summary);
    renderNewUsersGrid(userStats);
    renderPlanChart(userStats);
    loadRecentActivity();
    checkBotHealth();
    loadMaintenanceToggle();

    // Traffic chart range toggle
    document.querySelectorAll('.range-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            document.querySelectorAll('.range-btn').forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            loadTrafficChart(btn.dataset.range);
        });
    });
    loadTrafficChart('today');
}

async function loadRecentActivity() {
    const { data } = await sb.from('audit_log').select('*').order('created_at', { ascending: false }).limit(10);
    const list = document.getElementById('recent-activity-list');
    if (!data || data.length === 0) { list.innerHTML = `<p class="table-empty">No activity yet.</p>`; return; }
    const actionLabels = {
        plan_change: 'changed plan for', ad_slot_save: 'updated ad slot',
        admin_granted: 'granted admin access to', admin_removed: 'removed admin access for'
    };
    list.innerHTML = data.map(a => `
        <div style="display:flex;justify-content:space-between;padding:10px 0;border-bottom:1px solid var(--border-color);font-size:0.82rem;">
            <span><strong>${escapeHtml(a.actor_email)}</strong> ${actionLabels[a.action] || a.action} <span style="color:var(--accent-blue);">${escapeHtml(a.target || '')}</span></span>
            <span style="color:var(--text-muted);font-size:0.74rem;">${new Date(a.created_at).toLocaleString()}</span>
        </div>
    `).join('');
}

async function loadTopPagesAndReferrers() {
    const { data: pages } = await sb.rpc('get_top_pages');
    const { data: refs } = await sb.rpc('get_top_referrers');
    const renderBar = (rows, key) => (rows || []).map(r => {
        const max = Math.max(...rows.map(x => x.views), 1);
        const pct = Math.round((r.views / max) * 100);
        return `<div style="margin-bottom:10px;">
            <div style="display:flex;justify-content:space-between;font-size:0.8rem;margin-bottom:4px;">
                <span>${escapeHtml(r[key])}</span><span style="color:var(--text-muted);">${r.views}</span>
            </div>
            <div style="height:5px;background:rgba(255,255,255,0.06);border-radius:4px;">
                <div style="height:100%;width:${pct}%;background:var(--accent-blue);border-radius:4px;"></div>
            </div>
        </div>`;
    }).join('') || `<p class="table-empty">No data yet.</p>`;
    document.getElementById('top-pages-list').innerHTML = renderBar(pages, 'page');
    document.getElementById('top-referrers-list').innerHTML = renderBar(refs, 'referrer');
}

async function checkBotHealth() {
    const { data } = await sb.from('bot_heartbeat').select('*').eq('id', 1).maybeSingle();
    const dot = document.getElementById('bot-status-dot');
    const text = document.getElementById('bot-status-text');
    const pill = document.getElementById('bot-status-pill');
    if (!data || !data.last_ping) { text.textContent = 'Bot never pinged'; return; }

    const minsAgo = Math.round((Date.now() - new Date(data.last_ping).getTime()) / 60000);
    if (minsAgo <= 20) {
        pill.style.background = 'rgba(16,185,129,0.1)'; pill.style.color = 'var(--accent-green)'; pill.style.borderColor = 'rgba(16,185,129,0.25)';
        dot.style.background = 'var(--accent-green)';
        text.textContent = `Bot online · ${minsAgo}m ago`;
    } else {
        pill.style.background = 'rgba(239,68,68,0.1)'; pill.style.color = 'var(--accent-red)'; pill.style.borderColor = 'rgba(239,68,68,0.25)';
        dot.style.background = 'var(--accent-red)';
        text.textContent = `⚠️ Bot offline · ${minsAgo}m since last ping`;
    }
}

async function loadMaintenanceToggle() {
    const { data } = await sb.from('site_settings').select('value').eq('key', 'maintenance_mode').maybeSingle();
    const toggle = document.getElementById('maintenance-toggle');
    if (!toggle) return;
    toggle.checked = !!(data?.value?.is_active);
    toggle.onchange = async () => {
        const value = { is_active: toggle.checked };
        const { error } = await sb.from('site_settings')
            .upsert({ key: 'maintenance_mode', value, updated_at: new Date().toISOString() }, { onConflict: 'key' });
        if (error) { showToast('Failed to update: ' + error.message, true); toggle.checked = !toggle.checked; return; }
        showToast(toggle.checked ? 'Maintenance mode ON. Badge now showing on site.' : 'Maintenance mode OFF.');
        logAction('maintenance_toggled', toggle.checked ? 'on' : 'off');
    };
}

function renderTrafficStatGrid(s) {
    const grid = document.getElementById('traffic-stat-grid');
    if (!s) { grid.innerHTML = '<div class="stat-box">No traffic data yet.</div>'; return; }
    grid.innerHTML = `
        <div class="stat-box"><div class="stat-label">Views Today</div><div class="stat-value">${s.today_views ?? 0}</div><div class="stat-sub">${s.today_visitors ?? 0} unique visitors</div></div>
        <div class="stat-box"><div class="stat-label">Views This Week</div><div class="stat-value">${s.week_views ?? 0}</div><div class="stat-sub">${s.week_visitors ?? 0} unique visitors</div></div>
        <div class="stat-box"><div class="stat-label">Views This Month</div><div class="stat-value">${s.month_views ?? 0}</div><div class="stat-sub">${s.month_visitors ?? 0} unique visitors</div></div>
        <div class="stat-box"><div class="stat-label">All-Time Views</div><div class="stat-value">${s.all_time_views ?? 0}</div><div class="stat-sub">${s.all_time_visitors ?? 0} unique visitors</div></div>
    `;
}

function renderNewUsersGrid(u) {
    const grid = document.getElementById('newusers-stat-grid');
    if (!u) { grid.innerHTML = ''; return; }
    grid.innerHTML = `
        <div class="stat-box"><div class="stat-label">Today</div><div class="stat-value">${u.new_today ?? 0}</div></div>
        <div class="stat-box"><div class="stat-label">This Week</div><div class="stat-value">${u.new_this_week ?? 0}</div></div>
        <div class="stat-box"><div class="stat-label">This Month</div><div class="stat-value">${u.new_this_month ?? 0}</div></div>
    `;
}

async function refreshLiveVisitorCount() {
    const { data } = await sb.rpc('get_live_visitor_count');
    document.getElementById('live-visitor-count').textContent = data ?? 0;
}

function renderPlanChart(u) {
    const ctx = document.getElementById('plan-chart');
    if (!u) return;
    const dataVals = [u.free_users ?? 0, u.trial_users ?? 0, u.basic_users ?? 0, u.pro_users ?? 0, u.premium_users ?? 0];
    if (planChart) planChart.destroy();
    planChart = new Chart(ctx, {
        type: 'doughnut',
        data: {
            labels: ['Free', 'Trial', 'Basic', 'Pro', 'Premium'],
            datasets: [{
                data: dataVals,
                backgroundColor: ['#64748b', '#f59e0b', '#3b82f6', '#f59e0b', '#8b5cf6'],
                borderColor: '#161e2a', borderWidth: 2
            }]
        },
        options: {
            responsive: true,
            plugins: { legend: { position: 'bottom', labels: { color: '#94a3b8', font: { size: 11 } } } }
        }
    });
}

async function loadTrafficChart(range) {
    const ctx = document.getElementById('traffic-chart');
    let labels = [], views = [], visitors = [];

    if (range === 'today') {
        const { data } = await sb.rpc('get_hourly_traffic');
        const byHour = {};
        (data || []).forEach(r => byHour[r.hour] = r);
        for (let h = 0; h < 24; h++) {
            labels.push(h + ':00');
            views.push(byHour[h]?.views ?? 0);
            visitors.push(byHour[h]?.unique_visitors ?? 0);
        }
    } else if (range === 'week') {
        const { data } = await sb.rpc('get_daily_traffic', { days_back: 6 });
        (data || []).forEach(r => {
            labels.push(new Date(r.day).toLocaleDateString(undefined, { weekday: 'short' }));
            views.push(r.views); visitors.push(r.unique_visitors);
        });
    } else if (range === 'month') {
        const { data } = await sb.rpc('get_daily_traffic', { days_back: 29 });
        (data || []).forEach(r => {
            labels.push(new Date(r.day).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }));
            views.push(r.views); visitors.push(r.unique_visitors);
        });
    } else if (range === 'year') {
        const { data } = await sb.rpc('get_monthly_traffic', { months_back: 11 });
        (data || []).forEach(r => {
            labels.push(new Date(r.month).toLocaleDateString(undefined, { month: 'short', year: '2-digit' }));
            views.push(r.views); visitors.push(r.unique_visitors);
        });
    }

    if (trafficChart) trafficChart.destroy();
    trafficChart = new Chart(ctx, {
        type: 'line',
        data: {
            labels,
            datasets: [
                { label: 'Page Views', data: views, borderColor: '#3b82f6', backgroundColor: 'rgba(59,130,246,0.08)', fill: true, tension: 0.3 },
                { label: 'Unique Visitors', data: visitors, borderColor: '#06b6d4', backgroundColor: 'rgba(6,182,212,0.06)', fill: true, tension: 0.3 }
            ]
        },
        options: {
            responsive: true,
            interaction: { mode: 'index', intersect: false },
            plugins: { legend: { labels: { color: '#94a3b8' } } },
            scales: {
                x: { ticks: { color: '#64748b' }, grid: { color: 'rgba(255,255,255,0.04)' } },
                y: { ticks: { color: '#64748b' }, grid: { color: 'rgba(255,255,255,0.04)' }, beginAtZero: true }
            }
        }
    });
}

// ============================================================
// ✅ NEW: LIVE VISITOR DETAIL (country + current page, in the Overview tab)
// ============================================================
function countryFlagEmoji(code) {
    if (!code || code.length !== 2) return '🌐';
    const codePoints = [...code.toUpperCase()].map(c => 127397 + c.charCodeAt(0));
    return String.fromCodePoint(...codePoints);
}

async function loadLiveVisitorsDetail() {
    const list = document.getElementById('live-visitors-list');
    if (!list) return;
    const { data, error } = await sb.rpc('get_live_visitors_detail');
    if (error) { list.innerHTML = `<p class="table-empty">Failed to load: ${error.message}</p>`; return; }
    if (!data || data.length === 0) { list.innerHTML = `<p class="table-empty">No one online right now.</p>`; return; }

    list.innerHTML = data.map(v => {
        const onlineFor = v.first_seen ? Math.max(0, Math.round((Date.now() - new Date(v.first_seen).getTime()) / 60000)) : null;
        const place = [v.city, v.country_name].filter(Boolean).join(', ') || 'Unknown location';
        return `
        <div style="display:flex;flex-wrap:wrap;gap:10px;justify-content:space-between;align-items:center;padding:10px 0;border-bottom:1px solid var(--border-color);font-size:0.82rem;">
            <span>${countryFlagEmoji(v.country_code)} ${escapeHtml(place)}</span>
            <span style="color:var(--accent-blue);">${escapeHtml(v.current_page || 'N/A')}</span>
            <span style="color:var(--text-muted);">${escapeHtml(v.browser || 'Unknown')} · ${escapeHtml(v.device_type || 'Unknown')}</span>
            <span style="color:var(--text-muted);font-size:0.74rem;">${onlineFor !== null ? onlineFor + 'm online' : ''}</span>
        </div>`;
    }).join('');
}

function getRangeDates(metric) {
    const state = analyticsRangeState[metric] || { mode: '30d' };
    const today = new Date();
    const end = new Date(today);
    if (state.mode === 'custom' && state.start && state.end) {
        return { start_date: state.start, end_date: state.end };
    }
    let start = new Date(today);
    if (state.mode === 'yearly') start.setFullYear(start.getFullYear() - 1);
    else if (state.mode === 'all') start = new Date('2000-01-01');
    else start.setDate(start.getDate() - 30); // '30d' default
    return { start_date: start.toISOString().slice(0, 10), end_date: end.toISOString().slice(0, 10) };
}

function getRangeLabel(metric) {
    const state = analyticsRangeState[metric] || { mode: '30d' };
    if (state.mode === 'custom' && state.start && state.end) {
        const fmt = (d) => new Date(d + 'T00:00:00').toLocaleDateString('en-US', { month: 'short', year: 'numeric' });
        return state.start.slice(0, 7) === state.end.slice(0, 7) ? `(${fmt(state.start)})` : `(${fmt(state.start)} – ${fmt(state.end)})`;
    }
    if (state.mode === 'yearly') return '(Last 12 Months)';
    if (state.mode === 'all') return '(All Time)';
    return '(Last 30 Days)';
}

function refreshRangeLabel(metric) {
    const el = document.getElementById(`range-label-${metric}`);
    if (el) el.textContent = getRangeLabel(metric);
}

const ANALYTICS_RELOADERS = {
    country: loadCountryBreakdown,
    channels: loadTrafficChannels,
    utm: loadUtmCampaigns,
    deviceOs: loadDeviceBrowserOs,
    heatmap: loadWeeklyHeatmap
};

function openCustomRangeModal(metric) {
    _rangeModalTarget = metric;
    const modal = document.getElementById('range-modal');
    if (!modal) return;
    const state = analyticsRangeState[metric];
    document.getElementById('range-modal-start').value = state.start ? state.start.slice(0, 7) : '';
    document.getElementById('range-modal-end').value = state.end ? state.end.slice(0, 7) : '';
    modal.style.display = 'flex';
}

function closeCustomRangeModal() {
    const modal = document.getElementById('range-modal');
    if (modal) modal.style.display = 'none';
    _rangeModalTarget = null;
}

function applyCustomRange() {
    const startMonth = document.getElementById('range-modal-start').value;
    const endMonth = document.getElementById('range-modal-end').value;
    if (!startMonth || !endMonth) { showToast('Pick both a start and end month.', true); return; }
    if (startMonth > endMonth) { showToast('Start month must be before end month.', true); return; }

    const start_date = `${startMonth}-01`;
    const [endY, endM] = endMonth.split('-').map(Number);
    const lastDay = new Date(endY, endM, 0).getDate();
    const end_date = `${endMonth}-${String(lastDay).padStart(2, '0')}`;

    const metric = _rangeModalTarget;
    analyticsRangeState[metric] = { mode: 'custom', start: start_date, end: end_date };

    const group = document.querySelector(`.range-toggle[data-metric="${metric}"]`);
    if (group) {
        group.querySelectorAll('.analytics-range-btn').forEach(b => b.classList.remove('active'));
        const customBtn = group.querySelector('.analytics-range-btn[data-range="custom"]');
        if (customBtn) customBtn.classList.add('active');
    }

    refreshRangeLabel(metric);
    document.getElementById('range-modal').style.display = 'none';
    _rangeModalTarget = null;
    ANALYTICS_RELOADERS[metric]();
}

// ============================================================
// ✅ NEW: ANALYTICS TAB
// ============================================================
async function loadAnalyticsTab() {
    loadCountryBreakdown();
    loadDeviceBrowserOs();
    loadTrafficChannels();
    loadUtmCampaigns();
    loadEngagementStats();
    loadRecentEvents();
    loadPerfStats();
    loadRecentErrors();
    loadWeeklyHeatmap();   // ✅ NEW

    document.querySelectorAll('.analytics-range-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const group = btn.closest('.range-toggle');
            const metric = group.dataset.metric;
            if (btn.dataset.range === 'custom') { openCustomRangeModal(metric); return; }
            group.querySelectorAll('.analytics-range-btn').forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            analyticsRangeState[metric] = { mode: btn.dataset.range, start: null, end: null };
            refreshRangeLabel(metric);
            ANALYTICS_RELOADERS[metric]();
        });
    });
    document.getElementById('range-modal-cancel').addEventListener('click', closeCustomRangeModal);
    document.getElementById('range-modal-apply').addEventListener('click', applyCustomRange);
}

async function loadCountryBreakdown() {
    const list = document.getElementById('country-list');
    if (!list) return;
    const { data, error } = await sb.rpc('get_visitors_by_country', getRangeDates('country'));
    if (error) { list.innerHTML = `<p class="table-empty">${error.message}</p>`; return; }
    if (!data || data.length === 0) { list.innerHTML = `<p class="table-empty">No geographic data yet.</p>`; return; }

    const max = Math.max(...data.map(r => Number(r.visitors)), 1);
    list.innerHTML = data.map(r => `
        <div style="margin-bottom:10px;">
            <div style="display:flex;justify-content:space-between;font-size:0.8rem;margin-bottom:4px;">
                <span>${countryFlagEmoji(r.country_code)} ${escapeHtml(r.country_name || r.country_code || 'Unknown')}</span>
                <span style="color:var(--text-muted);">${r.visitors}</span>
            </div>
            <div style="height:5px;background:rgba(255,255,255,0.06);border-radius:4px;">
                <div style="height:100%;width:${Math.round((Number(r.visitors) / max) * 100)}%;background:var(--accent-blue);border-radius:4px;"></div>
            </div>
        </div>
    `).join('');
}

async function loadWeeklyHeatmap() {
    const container = document.getElementById('heatmap-container');
    if (!container) return;

    const { data, error } = await sb.rpc('get_weekly_heatmap', getRangeDates('heatmap'));
    if (error) { container.innerHTML = `<p class="table-empty">${error.message}</p>`; return; }
    if (!data || data.length === 0) {
        container.innerHTML = `<p class="table-empty">No traffic data yet. Heatmap fills as visitors arrive.</p>`;
        return;
    }

    // Build lookup: grid[day][hour] = visitor count
    const grid = {};
    let maxVal = 1;
    data.forEach(r => {
        if (!grid[r.day_of_week]) grid[r.day_of_week] = {};
        grid[r.day_of_week][r.hour_of_day] = Number(r.visitors);
        if (Number(r.visitors) > maxVal) maxVal = Number(r.visitors);
    });

    const days   = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const hours  = Array.from({ length: 24 }, (_, i) => i);

    // Header row: hour labels
    let html = `<div style="display:grid;grid-template-columns:44px repeat(24,1fr);gap:3px;margin-bottom:3px;">
        <div></div>
        ${hours.map(h => `<div class="heatmap-label">${h === 0 ? '12am' : h < 12 ? h+'am' : h === 12 ? '12pm' : (h-12)+'pm'}</div>`).join('')}
    </div>`;

    // One row per day
    days.forEach((dayLabel, dayIdx) => {
        html += `<div style="display:grid;grid-template-columns:44px repeat(24,1fr);gap:3px;margin-bottom:3px;">
            <div class="heatmap-label" style="line-height:1;display:flex;align-items:center;">${dayLabel}</div>`;
        hours.forEach(h => {
            const v   = (grid[dayIdx] && grid[dayIdx][h]) || 0;
            const pct = Math.round((v / maxVal) * 100);
            // Opacity range 0.05 (empty) → 0.95 (peak)
            const opacity = v === 0 ? 0.05 : 0.1 + (pct / 100) * 0.85;
            const tip = `${dayLabel} ${h}:00: ${v} visitor${v !== 1 ? 's' : ''}`;
            html += `<div class="heatmap-cell" 
                style="background:rgba(59,130,246,${opacity.toFixed(2)});" 
                data-tip="${tip}"></div>`;
        });
        html += `</div>`;
    });

    container.innerHTML = html;
}

async function loadDeviceBrowserOs() {
    const deviceList = document.getElementById('device-list');
    const browserList = document.getElementById('browser-list');
    const osList = document.getElementById('os-list');
    if (!deviceList || !browserList || !osList) return;

    const [devicesRes, browsersRes, osRes] = await Promise.all([
        sb.rpc('get_device_breakdown', getRangeDates('deviceOs')),
        sb.rpc('get_browser_breakdown', getRangeDates('deviceOs')),
        sb.rpc('get_os_breakdown', getRangeDates('deviceOs'))
    ]);

    const renderList = (rows, key) => {
        if (!rows || rows.length === 0) return `<p class="table-empty">No data yet.</p>`;
        const total = rows.reduce((s, r) => s + Number(r.sessions), 0) || 1;
        return rows.map(r => `
            <div style="display:flex;justify-content:space-between;font-size:0.8rem;padding:6px 0;border-bottom:1px solid var(--border-color);">
                <span>${escapeHtml(r[key] || 'Unknown')}</span>
                <span style="color:var(--text-muted);">${r.sessions} (${Math.round((Number(r.sessions) / total) * 100)}%)</span>
            </div>`).join('');
    };

    deviceList.innerHTML = renderList(devicesRes.data, 'device_type');
    browserList.innerHTML = renderList(browsersRes.data, 'browser');
    osList.innerHTML = renderList(osRes.data, 'os');
}

async function loadTrafficChannels() {
    const ctx = document.getElementById('channels-chart');
    if (!ctx) return;
    const { data, error } = await sb.rpc('get_traffic_channels', getRangeDates('channels'));
    if (error || !data || data.length === 0) return;

    if (channelsChart) channelsChart.destroy();
    channelsChart = new Chart(ctx, {
        type: 'doughnut',
        data: {
            labels: data.map(r => r.channel),
            datasets: [{
                data: data.map(r => r.sessions),
                backgroundColor: ['#3b82f6', '#10b981', '#f59e0b', '#8b5cf6', '#06b6d4', '#ef4444', '#64748b'],
                borderColor: '#161e2a', borderWidth: 2
            }]
        },
        options: {
            responsive: true,
            plugins: { legend: { position: 'bottom', labels: { color: '#94a3b8', font: { size: 11 } } } }
        }
    });
}

async function loadUtmCampaigns() {
    const tbody = document.getElementById('utm-table-body');
    if (!tbody) return;
    const { data, error } = await sb.rpc('get_utm_campaigns', getRangeDates('utm'));
    if (error) { tbody.innerHTML = `<tr><td colspan="4" class="table-empty">${error.message}</td></tr>`; return; }
    if (!data || data.length === 0) {
        tbody.innerHTML = `<tr><td colspan="4" class="table-empty">No campaign traffic yet. Add ?utm_source=...&utm_medium=...&utm_campaign=... to your marketing links.</td></tr>`;
        return;
    }
    tbody.innerHTML = data.map(r => `
        <tr>
            <td>${escapeHtml(r.utm_source || 'N/A')}</td>
            <td>${escapeHtml(r.utm_medium || 'N/A')}</td>
            <td>${escapeHtml(r.utm_campaign || 'N/A')}</td>
            <td>${r.sessions}</td>
        </tr>
    `).join('');
}

async function loadEngagementStats() {
    const grid = document.getElementById('engagement-stat-grid');
    if (!grid) return;
    const { data, error } = await sb.rpc('get_session_engagement', { days_back: 30 }).single();
    if (error || !data) { grid.innerHTML = '<div class="stat-box">No session data yet.</div>'; return; }

    const mins = data.avg_duration_seconds ? Math.round((data.avg_duration_seconds / 60) * 10) / 10 : 0;
    grid.innerHTML = `
        <div class="stat-box"><div class="stat-label">Bounce Rate</div><div class="stat-value">${data.bounce_rate_pct ?? 0}%</div><div class="stat-sub">${data.bounced_sessions ?? 0} of ${data.total_sessions ?? 0} sessions · 30 days</div></div>
        <div class="stat-box"><div class="stat-label">Avg Session Duration</div><div class="stat-value">${mins}m</div><div class="stat-sub">last 30 days</div></div>
    `;
}

async function loadRecentEvents() {
    const list = document.getElementById('recent-events-list');
    if (!list) return;
    const { data, error } = await sb.rpc('get_recent_events', { limit_count: 15 });
    if (error) { list.innerHTML = `<p class="table-empty">${error.message}</p>`; return; }
    if (!data || data.length === 0) { list.innerHTML = `<p class="table-empty">No events logged yet.</p>`; return; }

    const eventLabels = { outbound_click: 'clicked outbound link to', file_download: 'downloaded', video_play: 'played video' };
    list.innerHTML = data.map(e => `
        <div style="padding:8px 0;border-bottom:1px solid var(--border-color);font-size:0.8rem;">
            <div>${escapeHtml(eventLabels[e.event_type] || e.event_type)} <span style="color:var(--accent-blue);">${escapeHtml(e.event_label || '')}</span></div>
            <div style="color:var(--text-muted);font-size:0.74rem;">on ${escapeHtml(e.page || '')} · ${new Date(e.created_at).toLocaleString()}</div>
        </div>
    `).join('');
}

async function loadPerfStats() {
    const grid = document.getElementById('perf-stat-grid');
    if (!grid) return;
    const { data, error } = await sb.rpc('get_avg_page_load_time', { days_back: 7 }).single();
    if (error || !data || !data.avg_load_ms) { grid.innerHTML = '<div class="stat-box">No load-time data yet.</div>'; return; }

    grid.innerHTML = `
        <div class="stat-box"><div class="stat-label">Avg Page Load Time</div><div class="stat-value">${(data.avg_load_ms / 1000).toFixed(2)}s</div><div class="stat-sub">${data.sample_size} page loads · 7 days</div></div>
    `;
}

async function loadRecentErrors() {
    const list = document.getElementById('recent-errors-list');
    if (!list) return;
    const { data, error } = await sb.rpc('get_recent_errors', { limit_count: 15 });
    if (error) { list.innerHTML = `<p class="table-empty">${error.message}</p>`; return; }
    if (!data || data.length === 0) { list.innerHTML = `<p class="table-empty">No client-side errors logged. 🎉</p>`; return; }

    list.innerHTML = data.map(e => `
        <div style="padding:8px 0;border-bottom:1px solid var(--border-color);font-size:0.78rem;">
            <div style="color:var(--accent-red);">${escapeHtml(e.message || 'Unknown error')}</div>
            <div style="color:var(--text-muted);">${escapeHtml(e.page || '')}${e.source ? ' · ' + escapeHtml(e.source) : ''} · ${new Date(e.created_at).toLocaleString()}</div>
        </div>
    `).join('');
}

// ============================================================
// USERS TAB
// ============================================================
let allUsersCache = [];

async function loadUsersTab() {
    document.getElementById('export-users-csv-btn').addEventListener('click', exportUsersCsv);
    const { data, error } = await sb.from('profiles')
        .select('id, email, full_name, avatar_url, plan_tier, created_at, subscription_expiry')
        .order('created_at', { ascending: false })
        .limit(500); // hard ceiling for safety; pagination below works off this cache

    if (error) {
        document.getElementById('users-table-body').innerHTML =
            `<tr><td colspan="6" class="table-empty">Failed to load users: ${error.message}</td></tr>`;
        return;
    }

    allUsersCache = data || [];
    usersPage = 0;
    renderUsersTable();

    document.getElementById('user-search').addEventListener('input', () => { usersPage = 0; renderUsersTable(); });
    document.getElementById('user-plan-filter').addEventListener('change', () => { usersPage = 0; renderUsersTable(); });
}

function renderUsersTable() {
    const search = document.getElementById('user-search').value.trim().toLowerCase();
    const planFilter = document.getElementById('user-plan-filter').value;

    let filtered = allUsersCache.filter(u => {
        const matchesSearch = !search ||
            (u.full_name || '').toLowerCase().includes(search) ||
            (u.email || '').toLowerCase().includes(search);
        const matchesPlan = !planFilter || (u.plan_tier || 'free') === planFilter;
        return matchesSearch && matchesPlan;
    });

    const totalPages = Math.max(1, Math.ceil(filtered.length / USERS_PER_PAGE));
    usersPage = Math.min(usersPage, totalPages - 1);
    const pageItems = filtered.slice(usersPage * USERS_PER_PAGE, (usersPage + 1) * USERS_PER_PAGE);

    const tbody = document.getElementById('users-table-body');
    if (pageItems.length === 0) {
        tbody.innerHTML = `<tr><td colspan="6" class="table-empty">No users match this filter.</td></tr>`;
    } else {
        tbody.innerHTML = pageItems.map(u => {
            const plan = u.plan_tier || 'free';
            const initials = (u.full_name || u.email || '?').substring(0, 2).toUpperCase();
            const avatarHtml = u.avatar_url
                ? `<img class="user-avatar-sm" src="${escapeHtml(u.avatar_url)}">`
                : `<div class="user-avatar-fallback">${escapeHtml(initials)}</div>`;
            const joined = u.created_at ? new Date(u.created_at).toLocaleDateString() : 'N/A';
            const expiry = u.subscription_expiry ? new Date(u.subscription_expiry).toLocaleDateString() : 'N/A';

            return `
            <tr>
                <td><div class="user-cell">${avatarHtml}<span>${escapeHtml(u.full_name || 'Unnamed')}</span></div></td>
                <td>${escapeHtml(u.email || 'N/A')}</td>
                <td><span class="plan-badge plan-${plan}">${plan}</span></td>
                <td>${joined}</td>
                <td>${expiry}</td>
                <td>
                    <select class="plan-select-inline" data-user-id="${u.id}">
                        ${['free','trial','basic','pro','premium'].map(p =>
                            `<option value="${p}" ${p === plan ? 'selected' : ''}>${p}</option>`).join('')}
                    </select>
                </td>
            </tr>`;
        }).join('');

        tbody.querySelectorAll('.plan-select-inline').forEach(sel => {
            sel.addEventListener('change', () => {
                const oldPlan = pageItems.find(u => u.id === sel.dataset.userId)?.plan_tier || 'free';
                const isDowngrade = ['basic','pro','premium'].includes(oldPlan) && ['free','trial'].includes(sel.value);
                if (isDowngrade && !confirm(`This removes their paid access immediately. Continue?`)) {
                    sel.value = oldPlan; return;
                }
                updateUserPlan(sel.dataset.userId, sel.value);
            });
        });
    }

    renderUsersPager(totalPages);
}

function renderUsersPager(totalPages) {
    const pager = document.getElementById('users-pager');
    if (totalPages <= 1) { pager.innerHTML = ''; return; }
    let html = `<button ${usersPage === 0 ? 'disabled' : ''} id="pager-prev">‹ Prev</button>`;
    html += `<span style="color:var(--text-muted);font-size:0.82rem;align-self:center;">Page ${usersPage + 1} of ${totalPages}</span>`;
    html += `<button ${usersPage >= totalPages - 1 ? 'disabled' : ''} id="pager-next">Next ›</button>`;
    pager.innerHTML = html;
    document.getElementById('pager-prev')?.addEventListener('click', () => { usersPage--; renderUsersTable(); });
    document.getElementById('pager-next')?.addEventListener('click', () => { usersPage++; renderUsersTable(); });
}

async function updateUserPlan(userId, newPlan) {
    // Setting a fresh 30-day expiry whenever an admin manually assigns a paid plan.
    // Free/trial get expiry cleared.
    const payload = { plan_tier: newPlan };
    if (['basic', 'pro', 'premium'].includes(newPlan)) {
        const expiry = new Date();
        expiry.setDate(expiry.getDate() + 30);
        payload.subscription_expiry = expiry.toISOString();
    } else {
        payload.subscription_expiry = null;
    }

    const { error } = await sb.from('profiles').update(payload).eq('id', userId);
    if (error) {
        showToast('Failed to update plan: ' + error.message, true);
    } else {
        showToast('Plan updated successfully.');
        const cached = allUsersCache.find(u => u.id === userId);
        const oldPlan = cached?.plan_tier || 'free';
        if (cached) { cached.plan_tier = newPlan; cached.subscription_expiry = payload.subscription_expiry; }
        logAction('plan_change', cached?.email || userId, { from: oldPlan, to: newPlan });
        // Every paid plan given from here is an admin grant: $0, never counted as real income.
        if (['basic', 'pro', 'premium'].includes(newPlan)) {
            sb.from('payments').insert({
                user_id: userId, email: cached?.email || null, plan: newPlan, amount_usd: 0,
                source: 'admin_grant', period_days: 30, paid_at: new Date().toISOString(),
                note: 'Granted from admin Users tab', created_by: currentAdminEmail
            }).then(() => loadRevenueTab()).catch(() => {});
        }
    }
}

function escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = str ?? '';
    return div.innerHTML;
}

let _toastTimer = null;
function showToast(message, isError = false) {
    const toast = document.getElementById('admin-toast');
    if (!toast) return; // fail-soft — never let a missing element throw elsewhere
    toast.textContent = message;
    toast.classList.toggle('error', !!isError);
    toast.classList.add('show');
    clearTimeout(_toastTimer);
    _toastTimer = setTimeout(() => toast.classList.remove('show'), 3500);
}

function exportUsersCsv() {
    const rows = [['Name', 'Email', 'Plan', 'Joined', 'Expiry']];
    allUsersCache.forEach(u => rows.push([
        u.full_name || '', u.email || '', u.plan_tier || 'free',
        u.created_at ? new Date(u.created_at).toLocaleDateString() : '',
        u.subscription_expiry ? new Date(u.subscription_expiry).toLocaleDateString() : ''
    ]));
    const csv = rows.map(r => r.map(v => `"${String(v).replace(/"/g, '""')}"`).join(',')).join('\n');
    const blob = new Blob([csv], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `sapex_users_${new Date().toISOString().slice(0,10)}.csv`;
    a.click();
}

// ============================================================
// REVENUE TAB (reads the `payments` table; admin_grant rows are $0 test grants)
// ============================================================
let allPaymentsCache = [];

function revMoney(n) {
    return '$' + Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

async function loadRevenueTab() {
    const body = document.getElementById('revenue-month-body');
    if (!body) return;
    const { data, error } = await sb.from('payments').select('*').order('paid_at', { ascending: false }).limit(5000);
    if (error) {
        body.innerHTML = `<tr><td colspan="4" class="table-empty">Could not load payments: ${escapeHtml(error.message)}. Has the payments SQL been run in Supabase?</td></tr>`;
        return;
    }
    allPaymentsCache = data || [];
    document.getElementById('revenue-filter').onchange = renderRevenueTab;
    document.getElementById('revenue-add-btn').onclick = addManualPayment;
    if (!document.getElementById('rev-date').value) document.getElementById('rev-date').value = new Date().toISOString().slice(0, 10);
    renderRevenueTab();
}

function renderRevenueTab() {
    const mode = document.getElementById('revenue-filter').value;
    const rows = allPaymentsCache.filter(p =>
        mode === 'all' ? true : mode === 'grants' ? p.source === 'admin_grant' : p.source !== 'admin_grant');
    const who = p => p.user_id || p.email || p.id;
    const now = Date.now();
    const monthKey = d => new Date(d).toISOString().slice(0, 7);
    const thisMonth = new Date().toISOString().slice(0, 7);
    const thisYear = new Date().toISOString().slice(0, 4);

    const active = new Set(rows.filter(p => new Date(p.paid_at).getTime() + (p.period_days || 30) * 86400000 > now).map(who));
    const everPaid = new Set(rows.map(who));
    const sum = list => list.reduce((s, p) => s + Number(p.amount_usd || 0), 0);
    const monthRows = rows.filter(p => monthKey(p.paid_at) === thisMonth);
    const yearRows = rows.filter(p => monthKey(p.paid_at).slice(0, 4) === thisYear);
    const label = mode === 'grants' ? 'Granted' : 'Subscribers';

    document.getElementById('revenue-stat-grid').innerHTML = `
        <div class="stat-box"><div class="stat-label">${label} active now</div><div class="stat-value">${active.size}</div><div class="stat-sub">${everPaid.size} ever</div></div>
        <div class="stat-box"><div class="stat-label">This month</div><div class="stat-value">${revMoney(sum(monthRows))}</div><div class="stat-sub">${monthRows.length} payments</div></div>
        <div class="stat-box"><div class="stat-label">This year</div><div class="stat-value">${revMoney(sum(yearRows))}</div><div class="stat-sub">${yearRows.length} payments</div></div>
        <div class="stat-box"><div class="stat-label">All time</div><div class="stat-value">${revMoney(sum(rows))}</div><div class="stat-sub">${rows.length} payments</div></div>`;

    const byMonth = {};
    rows.forEach(p => {
        const k = monthKey(p.paid_at);
        (byMonth[k] = byMonth[k] || []).push(p);
    });
    const keys = Object.keys(byMonth).sort().reverse();
    document.getElementById('revenue-month-body').innerHTML = keys.length
        ? keys.map(k => `<tr><td>${k}</td><td>${byMonth[k].length}</td><td>${new Set(byMonth[k].map(who)).size}</td><td>${revMoney(sum(byMonth[k]))}</td></tr>`).join('')
        : `<tr><td colspan="4" class="table-empty">Nothing here for this filter yet.</td></tr>`;

    document.getElementById('revenue-list-body').innerHTML = rows.slice(0, 200).map(p => `
        <tr><td>${new Date(p.paid_at).toLocaleDateString()}</td><td>${escapeHtml(p.email || String(p.user_id || ''))}</td>
        <td><span class="plan-badge plan-${escapeHtml(p.plan)}">${escapeHtml(p.plan)}</span></td>
        <td>${revMoney(p.amount_usd)}</td><td>${p.source === 'admin_grant' ? 'Admin grant (test)' : 'Paid (NOWPayments)'}</td></tr>`).join('');
}

async function addManualPayment() {
    const email = document.getElementById('rev-email').value.trim().toLowerCase();
    const amount = Number(document.getElementById('rev-amount').value);
    const days = Number(document.getElementById('rev-days').value) || 30;
    const date = document.getElementById('rev-date').value;
    if (!email || !(amount > 0) || !date) { showToast('Enter the email, an amount above 0 and a date.', true); return; }
    const { data: prof } = await sb.from('profiles').select('id').ilike('email', email).maybeSingle();
    const { error } = await sb.from('payments').insert({
        user_id: prof?.id || null, email, plan: document.getElementById('rev-plan').value,
        amount_usd: amount, source: 'nowpayments', period_days: days,
        paid_at: new Date(date + 'T12:00:00Z').toISOString(),
        note: 'Added by hand in admin', created_by: currentAdminEmail
    });
    if (error) { showToast('Failed: ' + error.message, true); return; }
    showToast('Payment recorded.');
    logAction('payment_recorded', email, { amount_usd: amount });
    document.getElementById('rev-email').value = '';
    document.getElementById('rev-amount').value = '';
    loadRevenueTab();
}

// ============================================================
// ADS TAB
// ============================================================
async function loadAdsTab() {
    const { data, error } = await sb.from('ad_slots').select('*').order('display_order', { ascending: true });
    const grid = document.getElementById('ads-grid');

    if (error) { grid.innerHTML = `<p class="table-empty">Failed to load ad slots: ${error.message}</p>`; return; }
    renderAdsGrid(data || []);

    // loadAdsTab runs again on every tab switch and after each create, so
    // without this guard the button stacked a new listener each time and
    // eventually opened several dialogs on one click.
    const addBtn = document.getElementById('add-ad-slot-btn');
    if (addBtn && !addBtn.dataset.wired) {
        addBtn.dataset.wired = 'true';
        addBtn.addEventListener('click', createNewAdSlot);
    }
}

async function loadAnnouncementTab() {
    const { data } = await sb.from('site_settings').select('value').eq('key', 'homepage_announcement').maybeSingle();
    const v = data?.value || {};
    document.getElementById('ann-active').checked = !!v.is_active;
    document.getElementById('ann-title').value = v.title || '';
    document.getElementById('ann-date').value = v.badge_date || '';
    document.getElementById('ann-image').value = v.image_url || '';
    document.getElementById('ann-body').value = v.body || '';
    document.getElementById('ann-bullets').value = (v.bullets || []).join('\n');
    document.getElementById('ann-save-btn').onclick = saveAnnouncement;
}

async function saveAnnouncement() {
    const value = {
        is_active: document.getElementById('ann-active').checked,
        title: document.getElementById('ann-title').value.trim(),
        badge_date: document.getElementById('ann-date').value.trim(),
        image_url: document.getElementById('ann-image').value.trim(),
        body: document.getElementById('ann-body').value.trim(),
        bullets: document.getElementById('ann-bullets').value.split('\n').map(s => s.trim()).filter(Boolean)
    };
    const { error } = await sb.from('site_settings').update({ value, updated_at: new Date().toISOString() }).eq('key', 'homepage_announcement');
    if (error) showToast('Failed to save: ' + error.message, true);
    else { showToast('Announcement saved. Live on site now.'); logAction('announcement_updated', 'homepage_announcement'); }
}

// ============================================================
// CONFLICT MAP TAB
// Paste-a-shape editor for war_zones and war_casualty_points — the two
// intel-curated tables conflict_map.html reads for the "Territory
// Control" and "Casualty Reports" toggles. No SQL, no redeploy: saving
// here writes straight to the same tables the live map already polls.
// Every create/update/delete logs to the shared audit_log (logAction),
// which is also what the "Recent Changes" list below reads back — so
// the change history comes for free from infrastructure that already
// existed, and anything else in this admin panel that later wants an
// "upgrade record" can reuse the exact same pattern.
// ============================================================

const CM_ZONE_STATUS_COLORS = { captured: '#ef4444', front_line: '#f59e0b', contested: '#eab308', liberated: '#22c55e' };
const CM_METRIC_COLORS = { killed: '#ef4444', wounded: '#f59e0b', missing: '#94a3b8' };

async function loadConflictMapTab() {
    const [zonesRes, pointsRes] = await Promise.all([
        sb.from('war_zones').select('*').order('zone_name'),
        sb.from('war_casualty_points').select('*').order('location_name'),
    ]);
    renderZonesGrid(zonesRes.data || []);
    renderCasualtyGrid(pointsRes.data || []);
    loadConflictMapHistory();

    document.getElementById('cm-add-zone-btn').onclick = createNewZoneCard;
    document.getElementById('cm-add-casualty-btn').onclick = createNewCasualtyCard;
    initBountyAdmin();   // 🎯 bounty profiles: request form + review queue
}

/**
 * Pulls a single geometry out of whatever someone pasted from geojson.io
 * — the whole FeatureCollection, a single Feature, or just the bare
 * geometry — all three are things people actually copy depending on
 * what they clicked "Export" on, so all three are accepted. Returns
 * { geometry } on success or { error: 'plain-English message' } so the
 * caller can show it directly without translating anything.
 */
function extractGeometryFromPastedGeoJSON(raw) {
    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch (e) {
        return { error: "That doesn't look like valid JSON — make sure you copied the whole thing, including every { and [ bracket." };
    }

    let geometry = null;
    if (parsed && parsed.type === 'FeatureCollection') {
        if (!Array.isArray(parsed.features) || !parsed.features.length) return { error: 'That file has no shapes in it.' };
        geometry = parsed.features[0].geometry;
    } else if (parsed && parsed.type === 'Feature') {
        geometry = parsed.geometry;
    } else if (parsed && ['Polygon', 'MultiPolygon', 'Point', 'LineString'].includes(parsed.type)) {
        geometry = parsed;
    }

    if (!geometry || !geometry.type) return { error: "Couldn't find a shape in that paste." };
    return { geometry };
}

// ---------- Territory Zones ----------

function buildZoneCardHtml(zone) {
    const isNew = !zone;
    const z = zone || {
        id: '', zone_name: '', status: 'front_line', conflict_name: '', controlling_actor: '',
        country_iso3: '', source_name: '', source_url: '', last_verified: new Date().toISOString().slice(0, 10), geojson: null,
    };
    const color = CM_ZONE_STATUS_COLORS[z.status] || '#888';
    const pastedPreview = z.geojson ? JSON.stringify(z.geojson) : '';

    return `
    <div class="cm-card" data-id="${isNew ? 'new' : z.id}">
        <div class="cm-card-header">
            <h4>${isNew ? 'New zone' : escapeHtml(z.zone_name || 'Untitled zone')}</h4>
            <span class="cm-card-status-badge" style="background:${color}22;color:${color};">${(z.status || '').replace('_', ' ')}</span>
        </div>

        <label class="ad-field-label">Zone name</label>
        <input type="text" class="input-field cm-zone-name" value="${escapeHtml(z.zone_name || '')}" placeholder="e.g. Crimea">

        <div class="cm-card-row" style="margin-top:10px;">
            <div>
                <label class="ad-field-label">Status</label>
                <select class="input-field cm-zone-status">
                    <option value="captured" ${z.status === 'captured' ? 'selected' : ''}>Captured</option>
                    <option value="front_line" ${z.status === 'front_line' ? 'selected' : ''}>Front line</option>
                    <option value="contested" ${z.status === 'contested' ? 'selected' : ''}>Contested</option>
                    <option value="liberated" ${z.status === 'liberated' ? 'selected' : ''}>Liberated</option>
                </select>
            </div>
            <div>
                <label class="ad-field-label">Country (ISO3)</label>
                <input type="text" class="input-field cm-zone-iso3" value="${escapeHtml(z.country_iso3 || '')}" placeholder="UKR" maxlength="3" style="text-transform:uppercase;">
            </div>
        </div>

        <label class="ad-field-label">Conflict name</label>
        <input type="text" class="input-field cm-zone-conflict" value="${escapeHtml(z.conflict_name || '')}" placeholder="e.g. Russia–Ukraine War">

        <label class="ad-field-label">Controlling actor</label>
        <input type="text" class="input-field cm-zone-actor" value="${escapeHtml(z.controlling_actor || '')}" placeholder="e.g. Russia">

        <div class="cm-card-row" style="margin-top:10px;">
            <div>
                <label class="ad-field-label">Source name</label>
                <input type="text" class="input-field cm-zone-source-name" value="${escapeHtml(z.source_name || '')}" placeholder="e.g. ISW">
            </div>
            <div>
                <label class="ad-field-label">Last verified</label>
                <input type="date" class="input-field cm-zone-verified" value="${escapeHtml(z.last_verified || '')}">
            </div>
        </div>

        <label class="ad-field-label">Source URL</label>
        <input type="text" class="input-field cm-zone-source-url" value="${escapeHtml(z.source_url || '')}" placeholder="https://...">

        <label class="ad-field-label">Shape — paste from geojson.io</label>
        <textarea class="ad-html-override cm-zone-geojson" placeholder='Paste the whole file, a single feature, or just the {"type":"Polygon",...} shape — any of those work.' style="min-height:110px;">${escapeHtml(pastedPreview)}</textarea>
        <p class="cm-card-error"></p>

        <div class="cm-card-footer">
            <button class="btn-danger-small cm-zone-delete" ${isNew ? 'style="visibility:hidden;"' : ''}>Delete</button>
            <button class="btn-primary-small cm-zone-save"><i class="fa-solid fa-floppy-disk"></i> ${isNew ? 'Create' : 'Save'}</button>
        </div>
    </div>`;
}

function renderZonesGrid(zones) {
    const grid = document.getElementById('cm-zones-grid');
    grid.innerHTML = zones.length
        ? zones.map(buildZoneCardHtml).join('')
        : `<p class="table-empty">No zones yet. Click "New Zone" to add one.</p>`;
    wireZoneCards();
}

function wireZoneCards() {
    document.querySelectorAll('#cm-zones-grid .cm-card').forEach(card => {
        card.querySelector('.cm-zone-save').onclick = () => saveZoneCard(card);
        card.querySelector('.cm-zone-delete').onclick = () => deleteZoneCard(card);
    });
}

function createNewZoneCard() {
    const grid = document.getElementById('cm-zones-grid');
    const empty = grid.querySelector('.table-empty');
    if (empty) empty.remove();
    grid.insertAdjacentHTML('afterbegin', buildZoneCardHtml(null));
    wireZoneCards();
    grid.querySelector('.cm-card').scrollIntoView({ behavior: 'smooth', block: 'center' });
}

async function saveZoneCard(card) {
    const isNew = card.dataset.id === 'new';
    const errEl = card.querySelector('.cm-card-error');
    errEl.classList.remove('show');
    errEl.textContent = '';

    const zoneName = card.querySelector('.cm-zone-name').value.trim();
    if (!zoneName) { errEl.textContent = 'Give this zone a name.'; errEl.classList.add('show'); return; }

    const raw = card.querySelector('.cm-zone-geojson').value.trim();
    if (!raw) { errEl.textContent = 'Paste a shape from geojson.io first.'; errEl.classList.add('show'); return; }

    const { geometry, error: parseError } = extractGeometryFromPastedGeoJSON(raw);
    if (parseError) { errEl.textContent = parseError; errEl.classList.add('show'); return; }
    if (geometry.type !== 'Polygon' && geometry.type !== 'MultiPolygon') {
        errEl.textContent = `That's a ${geometry.type} shape, not a closed area — use the polygon tool in geojson.io, not the line or point tool, and double-click to close the loop.`;
        errEl.classList.add('show');
        return;
    }

    const status = card.querySelector('.cm-zone-status').value;
    const record = {
        zone_name: zoneName,
        status,
        country_iso3: card.querySelector('.cm-zone-iso3').value.trim().toUpperCase(),
        conflict_name: card.querySelector('.cm-zone-conflict').value.trim(),
        controlling_actor: card.querySelector('.cm-zone-actor').value.trim(),
        source_name: card.querySelector('.cm-zone-source-name').value.trim(),
        source_url: card.querySelector('.cm-zone-source-url').value.trim(),
        last_verified: card.querySelector('.cm-zone-verified').value || new Date().toISOString().slice(0, 10),
        geojson: geometry,
    };

    const saveBtn = card.querySelector('.cm-zone-save');
    saveBtn.disabled = true;

    if (isNew) {
        const { data, error } = await sb.from('war_zones').insert(record).select().single();
        saveBtn.disabled = false;
        if (error) { errEl.textContent = 'Save failed: ' + error.message; errEl.classList.add('show'); return; }
        card.dataset.id = data.id;
        card.querySelector('.cm-zone-delete').style.visibility = 'visible';
        saveBtn.innerHTML = '<i class="fa-solid fa-floppy-disk"></i> Save';
        showToast('Zone created and live on the map.');
        logAction('zone_created', zoneName, { summary: `Added zone "${zoneName}" (${status})` });
    } else {
        const { error } = await sb.from('war_zones').update(record).eq('id', card.dataset.id);
        saveBtn.disabled = false;
        if (error) { errEl.textContent = 'Save failed: ' + error.message; errEl.classList.add('show'); return; }
        showToast('Zone updated.');
        logAction('zone_updated', zoneName, { summary: `Updated zone "${zoneName}" (${status})` });
    }

    card.querySelector('.cm-card-header h4').textContent = zoneName;
    const badge = card.querySelector('.cm-card-status-badge');
    const color = CM_ZONE_STATUS_COLORS[status] || '#888';
    badge.style.background = color + '22';
    badge.style.color = color;
    badge.textContent = status.replace('_', ' ');
    loadConflictMapHistory();
}

async function deleteZoneCard(card) {
    if (card.dataset.id === 'new') { card.remove(); return; }
    const name = card.querySelector('.cm-zone-name').value.trim() || 'this zone';
    if (!confirm(`Delete "${name}" permanently? It disappears from the live map as soon as anyone (re)loads it.`)) return;
    const { error } = await sb.from('war_zones').delete().eq('id', card.dataset.id);
    if (error) { showToast('Failed to delete: ' + error.message, true); return; }
    card.remove();
    showToast('Zone deleted.');
    logAction('zone_deleted', name, { summary: `Deleted zone "${name}"` });
    loadConflictMapHistory();
    if (!document.querySelector('#cm-zones-grid .cm-card')) {
        document.getElementById('cm-zones-grid').innerHTML = `<p class="table-empty">No zones yet. Click "New Zone" to add one.</p>`;
    }
}

// ---------- Casualty Reports ----------

function buildCasualtyCardHtml(point) {
    const isNew = !point;
    const p = point || {
        id: '', location_name: '', conflict_name: '', country_iso3: '', metric_type: 'killed',
        value_numeric: '', value_text: '', as_of_date: new Date().toISOString().slice(0, 10),
        source_name: '', source_url: '', notes: '', latitude: '', longitude: '',
    };
    const color = CM_METRIC_COLORS[p.metric_type] || '#888';

    return `
    <div class="cm-card" data-id="${isNew ? 'new' : p.id}">
        <div class="cm-card-header">
            <h4>${isNew ? 'New report' : escapeHtml(p.location_name || 'Untitled')}</h4>
            <span class="cm-card-status-badge" style="background:${color}22;color:${color};">${escapeHtml(p.metric_type || '')}</span>
        </div>

        <label class="ad-field-label">Location name</label>
        <input type="text" class="input-field cm-cas-location" value="${escapeHtml(p.location_name || '')}" placeholder="e.g. Pokrovsk">

        <div class="cm-card-row" style="margin-top:10px;">
            <div>
                <label class="ad-field-label">Type</label>
                <select class="input-field cm-cas-metric">
                    <option value="killed" ${p.metric_type === 'killed' ? 'selected' : ''}>Killed</option>
                    <option value="wounded" ${p.metric_type === 'wounded' ? 'selected' : ''}>Wounded</option>
                    <option value="missing" ${p.metric_type === 'missing' ? 'selected' : ''}>Missing</option>
                </select>
            </div>
            <div>
                <label class="ad-field-label">Count (number)</label>
                <input type="number" class="input-field cm-cas-value-num" value="${escapeHtml(p.value_numeric === null || p.value_numeric === undefined ? '' : String(p.value_numeric))}" placeholder="e.g. 12">
            </div>
        </div>

        <label class="ad-field-label">Or a range/description (only used if Count is left blank)</label>
        <input type="text" class="input-field cm-cas-value-text" value="${escapeHtml(p.value_text || '')}" placeholder="e.g. 50–80">

        <div class="cm-card-row" style="margin-top:10px;">
            <div>
                <label class="ad-field-label">Latitude</label>
                <input type="text" class="input-field cm-cas-lat" value="${escapeHtml(p.latitude === null || p.latitude === undefined ? '' : String(p.latitude))}" placeholder="e.g. 48.2847">
            </div>
            <div>
                <label class="ad-field-label">Longitude</label>
                <input type="text" class="input-field cm-cas-lng" value="${escapeHtml(p.longitude === null || p.longitude === undefined ? '' : String(p.longitude))}" placeholder="e.g. 37.1817">
            </div>
        </div>
        <p class="ad-field-label" style="margin-top:2px;">Tip: right-click the spot on Google Maps — the top line shown is "lat, lng", click it to copy both. Or paste a point from geojson.io below and these two fields fill in automatically.</p>
        <textarea class="ad-html-override cm-cas-geojson-paste" placeholder='Optional — paste a {"type":"Point","coordinates":[lng,lat]} here to auto-fill Latitude/Longitude above' style="min-height:50px;"></textarea>

        <div class="cm-card-row" style="margin-top:10px;">
            <div>
                <label class="ad-field-label">Conflict name</label>
                <input type="text" class="input-field cm-cas-conflict" value="${escapeHtml(p.conflict_name || '')}" placeholder="e.g. Russia–Ukraine War">
            </div>
            <div>
                <label class="ad-field-label">Country (ISO3)</label>
                <input type="text" class="input-field cm-cas-iso3" value="${escapeHtml(p.country_iso3 || '')}" placeholder="UKR" maxlength="3" style="text-transform:uppercase;">
            </div>
        </div>

        <div class="cm-card-row" style="margin-top:10px;">
            <div>
                <label class="ad-field-label">Source name</label>
                <input type="text" class="input-field cm-cas-source-name" value="${escapeHtml(p.source_name || '')}" placeholder="e.g. Reuters">
            </div>
            <div>
                <label class="ad-field-label">As of date</label>
                <input type="date" class="input-field cm-cas-date" value="${escapeHtml(p.as_of_date || '')}">
            </div>
        </div>

        <label class="ad-field-label">Source URL</label>
        <input type="text" class="input-field cm-cas-source-url" value="${escapeHtml(p.source_url || '')}" placeholder="https://...">

        <label class="ad-field-label">Notes (optional)</label>
        <textarea class="ad-html-override cm-cas-notes" style="min-height:50px;">${escapeHtml(p.notes || '')}</textarea>
        <p class="cm-card-error"></p>

        <div class="cm-card-footer">
            <button class="btn-danger-small cm-cas-delete" ${isNew ? 'style="visibility:hidden;"' : ''}>Delete</button>
            <button class="btn-primary-small cm-cas-save"><i class="fa-solid fa-floppy-disk"></i> ${isNew ? 'Create' : 'Save'}</button>
        </div>
    </div>`;
}

function renderCasualtyGrid(points) {
    const grid = document.getElementById('cm-casualty-grid');
    grid.innerHTML = points.length
        ? points.map(buildCasualtyCardHtml).join('')
        : `<p class="table-empty">No casualty reports yet. Click "New Report" to add one.</p>`;
    wireCasualtyCards();
}

function wireCasualtyCards() {
    document.querySelectorAll('#cm-casualty-grid .cm-card').forEach(card => {
        card.querySelector('.cm-cas-save').onclick = () => saveCasualtyCard(card);
        card.querySelector('.cm-cas-delete').onclick = () => deleteCasualtyCard(card);

        const pasteBox = card.querySelector('.cm-cas-geojson-paste');
        pasteBox.addEventListener('input', () => {
            const raw = pasteBox.value.trim();
            if (!raw) return;
            const { geometry, error } = extractGeometryFromPastedGeoJSON(raw);
            if (error || !geometry || geometry.type !== 'Point' || !Array.isArray(geometry.coordinates)) return;
            const [lng, lat] = geometry.coordinates;
            card.querySelector('.cm-cas-lng').value = lng;
            card.querySelector('.cm-cas-lat').value = lat;
        });
    });
}

function createNewCasualtyCard() {
    const grid = document.getElementById('cm-casualty-grid');
    const empty = grid.querySelector('.table-empty');
    if (empty) empty.remove();
    grid.insertAdjacentHTML('afterbegin', buildCasualtyCardHtml(null));
    wireCasualtyCards();
    grid.querySelector('.cm-card').scrollIntoView({ behavior: 'smooth', block: 'center' });
}

async function saveCasualtyCard(card) {
    const isNew = card.dataset.id === 'new';
    const errEl = card.querySelector('.cm-card-error');
    errEl.classList.remove('show');
    errEl.textContent = '';

    const location = card.querySelector('.cm-cas-location').value.trim();
    if (!location) { errEl.textContent = 'Give this report a location name.'; errEl.classList.add('show'); return; }

    const lat = parseFloat(card.querySelector('.cm-cas-lat').value);
    const lng = parseFloat(card.querySelector('.cm-cas-lng').value);
    if (isNaN(lat) || isNaN(lng)) {
        errEl.textContent = 'Latitude and Longitude are required — type them in, or paste a point from geojson.io above.';
        errEl.classList.add('show');
        return;
    }

    const metricType = card.querySelector('.cm-cas-metric').value;
    const valueNumRaw = card.querySelector('.cm-cas-value-num').value.trim();
    const record = {
        location_name: location,
        latitude: lat,
        longitude: lng,
        metric_type: metricType,
        value_numeric: valueNumRaw ? Number(valueNumRaw) : null,
        value_text: card.querySelector('.cm-cas-value-text').value.trim() || null,
        conflict_name: card.querySelector('.cm-cas-conflict').value.trim(),
        country_iso3: card.querySelector('.cm-cas-iso3').value.trim().toUpperCase(),
        source_name: card.querySelector('.cm-cas-source-name').value.trim(),
        source_url: card.querySelector('.cm-cas-source-url').value.trim(),
        as_of_date: card.querySelector('.cm-cas-date').value || new Date().toISOString().slice(0, 10),
        notes: card.querySelector('.cm-cas-notes').value.trim() || null,
    };

    const saveBtn = card.querySelector('.cm-cas-save');
    saveBtn.disabled = true;

    if (isNew) {
        const { data, error } = await sb.from('war_casualty_points').insert(record).select().single();
        saveBtn.disabled = false;
        if (error) { errEl.textContent = 'Save failed: ' + error.message; errEl.classList.add('show'); return; }
        card.dataset.id = data.id;
        card.querySelector('.cm-cas-delete').style.visibility = 'visible';
        saveBtn.innerHTML = '<i class="fa-solid fa-floppy-disk"></i> Save';
        showToast('Casualty report created and live on the map.');
        logAction('casualty_created', location, { summary: `Added ${metricType} report at "${location}"` });
    } else {
        const { error } = await sb.from('war_casualty_points').update(record).eq('id', card.dataset.id);
        saveBtn.disabled = false;
        if (error) { errEl.textContent = 'Save failed: ' + error.message; errEl.classList.add('show'); return; }
        showToast('Casualty report updated.');
        logAction('casualty_updated', location, { summary: `Updated ${metricType} report at "${location}"` });
    }

    card.querySelector('.cm-card-header h4').textContent = location;
    const badge = card.querySelector('.cm-card-status-badge');
    const color = CM_METRIC_COLORS[metricType] || '#888';
    badge.style.background = color + '22';
    badge.style.color = color;
    badge.textContent = metricType;
    loadConflictMapHistory();
}

async function deleteCasualtyCard(card) {
    if (card.dataset.id === 'new') { card.remove(); return; }
    const name = card.querySelector('.cm-cas-location').value.trim() || 'this report';
    if (!confirm(`Delete the report at "${name}" permanently?`)) return;
    const { error } = await sb.from('war_casualty_points').delete().eq('id', card.dataset.id);
    if (error) { showToast('Failed to delete: ' + error.message, true); return; }
    card.remove();
    showToast('Casualty report deleted.');
    logAction('casualty_deleted', name, { summary: `Deleted report at "${name}"` });
    loadConflictMapHistory();
    if (!document.querySelector('#cm-casualty-grid .cm-card')) {
        document.getElementById('cm-casualty-grid').innerHTML = `<p class="table-empty">No casualty reports yet. Click "New Report" to add one.</p>`;
    }
}

// ---------- Recent Changes (reuses the existing audit_log table) ----------

async function loadConflictMapHistory() {
    const { data } = await sb.from('audit_log')
        .select('*')
        .in('action', ['zone_created', 'zone_updated', 'zone_deleted', 'casualty_created', 'casualty_updated', 'casualty_deleted'])
        .order('created_at', { ascending: false })
        .limit(25);
    renderConflictMapHistory(data || []);
}

function renderConflictMapHistory(rows) {
    const list = document.getElementById('cm-history-list');
    if (!rows.length) { list.innerHTML = `<p class="table-empty">No changes yet.</p>`; return; }
    list.innerHTML = rows.map(r => {
        const when = new Date(r.created_at).toLocaleString();
        const summary = (r.details && r.details.summary) ? r.details.summary : r.action;
        return `<div class="cm-history-row">
            <span class="cm-h-main">${escapeHtml(summary)}</span>
            <span class="cm-h-meta">${escapeHtml(r.actor_email || 'unknown')} · ${escapeHtml(when)}</span>
        </div>`;
    }).join('');
}

let allRedeemCodesCache = [];

function initRedeemCodesTab() {
    document.getElementById('rc-generate-btn').addEventListener('click', generateRedeemCodes);
    document.getElementById('rc-refresh-btn').addEventListener('click', loadRedeemCodes);
    document.getElementById('rc-search').addEventListener('input', renderRedeemCodesTable);
    document.getElementById('rc-status-filter').addEventListener('change', renderRedeemCodesTable);
    document.getElementById('rc-export-csv-btn').addEventListener('click', exportRedeemCodesCsv);
    loadRedeemCodes();
}

function generateOneCode() {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    const bytes = new Uint32Array(16);
    crypto.getRandomValues(bytes);
    let code = '';
    for (let i = 0; i < 16; i++) code += alphabet[bytes[i] % 26];
    return code;
}

function formatCodeForDisplay(code) {
    return code.replace(/(.{4})/g, '$1-').replace(/-$/, '');
}

async function generateRedeemCodes() {
    const plan = document.getElementById('rc-form-plan').value;
    const months = parseInt(document.getElementById('rc-form-months').value, 10);
    const count = parseInt(document.getElementById('rc-form-count').value, 10);
    const note = document.getElementById('rc-form-note').value.trim() || null;
    const statusEl = document.getElementById('rc-form-status');
    const btn = document.getElementById('rc-generate-btn');

    if (!months || months < 1 || months > 60) { statusEl.textContent = 'Enter a valid duration (1–60 months).'; return; }
    if (!count  || count  < 1 || count  > 200) { statusEl.textContent = 'Enter a valid count (1–200).'; return; }

    btn.disabled = true;
    statusEl.textContent = `Generating ${count} code(s)...`;

    const seen = new Set();
    const rows = [];
    while (rows.length < count) {
        const code = generateOneCode();
        if (seen.has(code)) continue;
        seen.add(code);
        rows.push({ code, plan_tier: plan, duration_months: months, note, created_by: currentAdminEmail });
    }

    const { data, error } = await sb.from('redeem_codes').insert(rows).select();
    btn.disabled = false;

    if (error) {
        statusEl.textContent = 'Failed: ' + error.message;
        showToast('Failed to generate codes: ' + error.message, true);
        return;
    }

    statusEl.textContent = `✅ Generated ${data.length} code(s).`;
    showToast(`Generated ${data.length} redeem code(s).`);
    logAction('redeem_codes_generated', plan, { count: data.length, months, note });

    const box  = document.getElementById('rc-generated-box');
    const list = document.getElementById('rc-generated-list');
    list.innerHTML = data.map(r => formatCodeForDisplay(r.code)).join('<br>');
    box.style.display = 'block';
    document.getElementById('rc-copy-all-btn').onclick = () => {
        navigator.clipboard.writeText(data.map(r => formatCodeForDisplay(r.code)).join('\n'));
        showToast('Copied to clipboard.');
    };

    loadRedeemCodes();
}

async function loadRedeemCodes() {
    const { data, error } = await sb.from('redeem_codes')
        .select('id, code, plan_tier, duration_months, status, note, created_at, redeemed_email, redeemed_at')
        .order('created_at', { ascending: false })
        .limit(1000);

    if (error) {
        document.getElementById('rc-table-body').innerHTML =
            `<tr><td colspan="9" class="table-empty">Failed to load codes: ${error.message}</td></tr>`;
        return;
    }
    allRedeemCodesCache = data || [];
    renderRedeemCodesTable();
}

function renderRedeemCodesTable() {
    const search = document.getElementById('rc-search').value.trim().toLowerCase();
    const statusFilter = document.getElementById('rc-status-filter').value;

    const filtered = allRedeemCodesCache.filter(r => {
        const matchesSearch = !search || r.code.toLowerCase().includes(search) || (r.note || '').toLowerCase().includes(search);
        const matchesStatus = !statusFilter || r.status === statusFilter;
        return matchesSearch && matchesStatus;
    });

    const tbody = document.getElementById('rc-table-body');
    if (!filtered.length) {
        tbody.innerHTML = `<tr><td colspan="9" class="table-empty">No codes match this filter.</td></tr>`;
        return;
    }

    tbody.innerHTML = filtered.map(r => `
        <tr>
            <td style="font-family:var(--font-mono);white-space:nowrap;">${formatCodeForDisplay(r.code)}</td>
            <td><span class="plan-badge plan-${r.plan_tier}">${r.plan_tier}</span></td>
            <td>${r.duration_months}</td>
            <td><span class="status-badge status-${r.status}">${r.status}</span></td>
            <td>${escapeHtml(r.note || 'N/A')}</td>
            <td>${new Date(r.created_at).toLocaleDateString()}</td>
            <td>${escapeHtml(r.redeemed_email || 'N/A')}</td>
            <td>${r.redeemed_at ? new Date(r.redeemed_at).toLocaleDateString() : 'N/A'}</td>
            <td>${r.status === 'active' ? `<button class="btn-ghost-small rc-revoke-btn" data-id="${r.id}">Revoke</button>` : ''}</td>
        </tr>`).join('');

    tbody.querySelectorAll('.rc-revoke-btn').forEach(btn => {
        btn.addEventListener('click', () => revokeRedeemCode(btn.dataset.id));
    });
}

async function revokeRedeemCode(id) {
    if (!confirm('Revoke this code? It can no longer be redeemed.')) return;
    const { error } = await sb.from('redeem_codes').update({ status: 'revoked' }).eq('id', id);
    if (error) { showToast('Failed to revoke: ' + error.message, true); return; }
    showToast('Code revoked.');
    logAction('redeem_code_revoked', id);
    loadRedeemCodes();
}

function exportRedeemCodesCsv() {
    const rows = [['Code', 'Plan', 'Months', 'Status', 'Note', 'Created', 'Redeemed By', 'Redeemed At']];
    allRedeemCodesCache.forEach(r => rows.push([
        formatCodeForDisplay(r.code), r.plan_tier, r.duration_months, r.status, r.note || '',
        new Date(r.created_at).toLocaleDateString(),
        r.redeemed_email || '', r.redeemed_at ? new Date(r.redeemed_at).toLocaleDateString() : ''
    ]));
    const csv = rows.map(row => row.map(v => `"${String(v).replace(/"/g, '""')}"`).join(',')).join('\n');
    const blob = new Blob([csv], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `redeem-codes-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
}

// ============================================================
// PREDICTIONS TAB — manually add a Prediction Arena ticket
// ============================================================
let paQuestionManuallyEdited = false;

// Categories the bot can actually check against a live price feed.
// Everything else is a manual ticket: admin supplies the AI call and later
// resolves the outcome by hand — the bot skips these rows entirely.
const PA_BOT_CATEGORIES = ['Crypto', 'Stock'];

function paGetEffectiveCategory() {
    const sel = document.getElementById('pa-form-category').value;
    if (sel === '__custom__') {
        return document.getElementById('pa-form-category-custom').value.trim() || 'Custom';
    }
    return sel;
}

function paIsBotCategory(cat) {
    return PA_BOT_CATEGORIES.includes(cat);
}

function paGetTicketType() {
    return document.getElementById('pa-form-type').value;
}

function paSyncCategoryFields() {
    const isCustom = document.getElementById('pa-form-category').value === '__custom__';
    document.getElementById('pa-form-category-custom').style.display = isCustom ? 'block' : 'none';

    const isBotCat = paIsBotCategory(paGetEffectiveCategory());
    const type = paGetTicketType();
    // The price-analysis bot can only auto-resolve a classic Yes/No
    // "above or below a target price" ticket. Up/Down and Multi-Option
    // tickets can NEVER be auto-analyzed, even under Crypto/Stock, so
    // they need the manual AI fields regardless of category.
    const isBotAnalyzable = isBotCat && type === 'binary';
    document.getElementById('pa-price-fields').style.display = isBotAnalyzable ? 'contents' : 'none';
    document.getElementById('pa-manual-ai-fields').style.display = isBotAnalyzable ? 'none' : 'block';
    document.getElementById('pa-form-asset-label').textContent = isBotCat ? 'Asset' : 'Subject / Topic';
    document.getElementById('pa-form-asset').placeholder = isBotCat ? 'e.g. BTC/USDT or AAPL' : 'e.g. 2028 US Presidential Election';

    paRefreshSuggestedQuestion();
}

function paSyncTicketType() {
    const type = paGetTicketType();
    document.getElementById('pa-single-subject-field').style.display = type === 'multi' ? 'none' : 'block';
    document.getElementById('pa-multi-options-fields').style.display = type === 'multi' ? 'block' : 'none';
    if (type === 'multi' && document.getElementById('pa-multi-options-list').children.length === 0) {
        paAddOptionRow('');
        paAddOptionRow('');
    }

    const isMulti = type === 'multi';
    document.getElementById('pa-form-manual-verdict').style.display = isMulti ? 'none' : 'block';
    document.getElementById('pa-form-manual-ai-option').style.display = isMulti ? 'block' : 'none';
    document.getElementById('pa-form-manual-verdict-label').textContent = isMulti ? 'AI Call (which option wins)' : 'AI Call';
    if (isMulti) paRefreshAiOptionPicker();

    paSyncCategoryFields();
}

function paRefreshAiOptionPicker() {
    const select = document.getElementById('pa-form-manual-ai-option');
    const previous = select.value;
    const options = paGetOptionValues();
    select.innerHTML = '<option value="">Not set yet</option>'
        + options.map(label => `<option value="${escapeHtml(label)}">${escapeHtml(label)}</option>`).join('');
    if (options.includes(previous)) select.value = previous;
}

function paAddOptionRow(value) {
    const list = document.getElementById('pa-multi-options-list');
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;gap:8px;margin-top:8px;align-items:center;';
    row.innerHTML = `
        <input type="text" class="input-field pa-multi-option-input" style="flex:1;" placeholder="e.g. Anna Kelly" value="${value ? escapeHtml(value) : ''}">
        <button type="button" class="btn-danger-small pa-multi-remove-option-btn" title="Remove">✕</button>`;
    row.querySelector('.pa-multi-remove-option-btn').addEventListener('click', () => {
        row.remove();
        paRefreshSuggestedQuestion();
        paRefreshAiOptionPicker();
    });
    row.querySelector('.pa-multi-option-input').addEventListener('input', () => {
        paRefreshSuggestedQuestion();
        paRefreshAiOptionPicker();
    });
    list.appendChild(row);
}

function paGetOptionValues() {
    return [...document.querySelectorAll('.pa-multi-option-input')]
        .map(el => el.value.trim())
        .filter(Boolean);
}

function paDefaultResolvesAt() {
    const d = new Date(Date.now() + 24 * 60 * 60 * 1000);
    d.setSeconds(0, 0);
    const pad = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function paBuildSuggestedQuestion() {
    const type = paGetTicketType();
    const resolvesRaw = document.getElementById('pa-form-resolves').value;
    let dateLabel = '[date]';
    if (resolvesRaw) {
        const d = new Date(resolvesRaw);
        if (!isNaN(d)) {
            dateLabel = d.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'UTC' }) + ' UTC';
        }
    }

    if (type === 'multi') {
        const opts = paGetOptionValues();
        const subject = opts.length ? opts.join(' vs ') : '[options]';
        return `Which of these wins: ${subject}? (resolves ${dateLabel})`;
    }

    const asset = document.getElementById('pa-form-asset').value.trim() || (paIsBotCategory(paGetEffectiveCategory()) ? '[asset]' : '[subject]');

    if (type === 'updown') {
        return `Will ${asset} be Up or Down by ${dateLabel}?`;
    }
    if (!paIsBotCategory(paGetEffectiveCategory())) {
        return `Will ${asset} happen by ${dateLabel}?`;
    }
    const direction = document.getElementById('pa-form-direction').value === 'below' ? 'below' : 'above';
    const target = document.getElementById('pa-form-target').value;
    const targetLabel = target ? `$${Number(target).toLocaleString()}` : '$[target]';
    return `Will ${asset} close ${direction} ${targetLabel} by ${dateLabel}?`;
}

function paRefreshSuggestedQuestion() {
    if (paQuestionManuallyEdited) return;
    document.getElementById('pa-form-question').value = paBuildSuggestedQuestion();
}

function initPredictionsForm() {
    document.getElementById('pa-form-resolves').value = paDefaultResolvesAt();

    ['pa-form-asset', 'pa-form-direction', 'pa-form-target', 'pa-form-resolves'].forEach(id => {
        const el = document.getElementById(id);
        el.addEventListener('input', paRefreshSuggestedQuestion);
        el.addEventListener('change', paRefreshSuggestedQuestion);
    });
    document.getElementById('pa-form-question').addEventListener('input', () => { paQuestionManuallyEdited = true; });
    document.getElementById('pa-form-category').addEventListener('change', paSyncCategoryFields);
    document.getElementById('pa-form-category-custom').addEventListener('input', paSyncCategoryFields);
    document.getElementById('pa-form-type').addEventListener('change', paSyncTicketType);
    document.getElementById('pa-multi-add-option-btn').addEventListener('click', () => paAddOptionRow(''));

    paSyncTicketType();
    document.getElementById('pa-post-btn').addEventListener('click', postPredictionTicket);
}

async function loadPredictionsTab() {
    initPredictionsForm();
    await refreshPredictionsList();
    initPredictionUpdatesPanel();
    initEventForecastForm();
}

async function refreshPredictionsList() {
    const tbody = document.getElementById('pa-tickets-table-body');
    const { data, error } = await sb
        .from('prediction_tickets')
        .select('*')
        .order('created_at', { ascending: false })
        .limit(50);

    if (error) {
        tbody.innerHTML = `<tr><td colspan="6" class="table-empty">Failed to load: ${escapeHtml(error.message)}</td></tr>`;
        return;
    }
    if (!data || data.length === 0) {
        tbody.innerHTML = `<tr><td colspan="6" class="table-empty">No tickets yet.</td></tr>`;
        return;
    }

    // Open tickets first (most recent first), resolved ones sink to the
    // bottom (also most-recently-resolved first within that group) — this
    // was previously sorted by created_at alone, so a resolved ticket just
    // stayed wherever it was originally created instead of moving out of
    // the way once nobody needs to act on it anymore.
    data.sort((a, b) => {
        const aOpen = a.status === 'open', bOpen = b.status === 'open';
        if (aOpen !== bOpen) return aOpen ? -1 : 1;
        return new Date(b.created_at) - new Date(a.created_at);
    });

    tbody.innerHTML = data.map(t => {
        const verdict = t.ai_prediction
            ? `${escapeHtml(t.ai_prediction.toUpperCase())} (${t.ai_confidence}%)`
            : (t.bot_excluded
                ? `<span style="color:var(--text-muted);">Manual, not set</span>`
                : `<span style="color:var(--text-muted);">Analyzing...</span>`);
        const statusLabel = t.status === 'open'
            ? '<span style="color:#f0b90b;">Open</span>'
            : `<span style="color:${t.actual_outcome === 'yes' ? '#00d4aa' : '#ef4444'};">Resolved: ${escapeHtml((t.actual_outcome || 'N/A').toUpperCase())}</span>`;
        const actionBtns = t.status === 'open'
            ? `<button class="btn-primary-small pa-resolve-btn" data-outcome="yes" style="padding:5px 10px;font-size:0.72rem;margin-right:4px;">Resolve ✓</button>
               <button class="btn-primary-small pa-resolve-btn" data-outcome="no" style="padding:5px 10px;font-size:0.72rem;margin-right:4px;background:linear-gradient(135deg,var(--accent-red),var(--accent-yellow));">Resolve ✗</button>
               <button class="btn-danger-small pa-delete-btn">Delete</button>`
            : `<button class="btn-danger-small pa-delete-btn">Delete</button>`;
        const typeLabel = { binary: 'Yes/No', updown: 'Up/Down', multi: 'Multi-Option' }[t.ticket_type] || 'Yes/No';
        const voteCell = t.ticket_type === 'multi'
            ? `<span style="color:var(--text-muted);">See options</span>`
            : `${t.yes_votes || 0} Y / ${t.no_votes || 0} N`;
        return `
        <tr data-ticket-id="${t.id}">
            <td style="max-width:320px;">${escapeHtml(t.question)}<br><span style="font-size:0.68rem;color:var(--accent-blue);">${typeLabel}</span></td>
            <td>${t.source === 'admin' ? 'Admin' : 'Bot'}</td>
            <td>${statusLabel}</td>
            <td>${verdict}</td>
            <td>${voteCell}</td>
            <td style="white-space:nowrap;">${actionBtns}</td>
        </tr>`;
    }).join('');

    tbody.querySelectorAll('tr').forEach(row => {
        const id = row.dataset.ticketId;
        const delBtn = row.querySelector('.pa-delete-btn');
        if (id && delBtn) delBtn.addEventListener('click', () => deletePredictionTicket(id, row));
        row.querySelectorAll('.pa-resolve-btn').forEach(btn => {
            btn.addEventListener('click', () => resolvePredictionTicket(id, btn.dataset.outcome, row));
        });
    });

    populateUpdateTicketSelect(data);
}

// ------------------------------------------------------------
// 🗞️ Prediction Arena — News & Updates timeline (per ticket)
// Powers the timeline shown on each ticket's detail view in the
// standalone prediction_arena.html page.
// ------------------------------------------------------------
function populateUpdateTicketSelect(tickets) {
    const select = document.getElementById('pa-update-ticket-select');
    if (!select) return;
    const previouslySelected = select.value;

    select.innerHTML = (tickets || []).map(t =>
        `<option value="${t.id}">#${t.id}: ${escapeHtml((t.question || '').slice(0, 70))}${(t.question || '').length > 70 ? '...' : ''}</option>`
    ).join('');

    if (previouslySelected && [...select.options].some(o => o.value === previouslySelected)) {
        select.value = previouslySelected;
    }
}

const PA_IMPACT_META = {
    high_positive: { label: 'Strongly Supports (+18%)', color: '#00d4aa' },
    low_positive:  { label: 'Mildly Supports (+7%)',    color: '#00d4aa' },
    neutral:       { label: 'Informational (0%)',       color: 'var(--text-muted)' },
    low_negative:  { label: 'Mildly Against (-7%)',     color: '#ef4444' },
    high_negative: { label: 'Strongly Against (-18%)',  color: '#ef4444' }
};
const PA_IMPACT_OPTIONS_HTML = Object.entries(PA_IMPACT_META)
    .map(([val, meta]) => `<option value="${val}">${meta.label}</option>`).join('');

function initPredictionUpdatesPanel() {
    const select = document.getElementById('pa-update-ticket-select');
    const postBtn = document.getElementById('pa-update-post-btn');
    if (!select || select.dataset.wired) return; // avoid double-binding on repeat tab visits
    select.dataset.wired = 'true';

    select.addEventListener('change', () => loadTicketUpdates(select.value));
    postBtn.addEventListener('click', postTicketUpdate);

    if (select.value) loadTicketUpdates(select.value);
    loadPendingUpdates();
}

// ------------------------------------------------------------
// Global queue of bot-drafted updates awaiting approval, across every
// ticket. Nothing here is public until you approve it.
// ------------------------------------------------------------
async function loadPendingUpdates() {
    const wrap = document.getElementById('pa-pending-list');
    if (!wrap) return;
    wrap.innerHTML = `<p class="tab-hint">Loading...</p>`;

    const { data, error } = await sb
        .from('prediction_ticket_updates')
        .select('*, prediction_tickets(question)')
        .eq('status', 'pending')
        .order('created_at', { ascending: true });

    if (error) {
        wrap.innerHTML = `<p class="tab-hint" style="color:var(--accent-red);">Failed to load: ${escapeHtml(error.message)}</p>`;
        return;
    }
    if (!data || !data.length) {
        wrap.innerHTML = `<p class="tab-hint">Nothing pending. Social_bot.py posts drafts here as it finds relevant news.</p>`;
        return;
    }

    wrap.innerHTML = data.map(u => {
        const ticketLabel = u.prediction_tickets?.question || `Ticket #${u.ticket_id}`;
        return `
        <div data-pending-id="${u.id}" style="border:1px solid var(--border-color);border-radius:8px;padding:12px 14px;margin-bottom:10px;">
            <div style="font-size:0.72rem;color:var(--accent-blue);font-weight:600;">#${u.ticket_id}: ${escapeHtml(ticketLabel.slice(0, 90))}</div>
            <div style="font-size:0.88rem;color:var(--text-secondary);margin:6px 0 10px;">${escapeHtml(u.note)}</div>
            <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
                <select class="input-field pa-pending-impact" style="width:auto;">${PA_IMPACT_OPTIONS_HTML}</select>
                <button class="btn-primary-small pa-pending-approve-btn"><i class="fa-solid fa-check"></i> Approve</button>
                <button class="btn-danger-small pa-pending-reject-btn">Reject</button>
                <span style="font-size:0.7rem;color:var(--text-muted);margin-left:auto;">${new Date(u.created_at).toLocaleString()}</span>
            </div>
        </div>`;
    }).join('');

    // Pre-select the bot's suggested impact, if it set one.
    data.forEach(u => {
        const row = wrap.querySelector(`[data-pending-id="${u.id}"]`);
        if (row && u.impact) row.querySelector('.pa-pending-impact').value = u.impact;
    });

    wrap.querySelectorAll('[data-pending-id]').forEach(row => {
        const id = row.dataset.pendingId;
        row.querySelector('.pa-pending-approve-btn').addEventListener('click', () => {
            const impact = row.querySelector('.pa-pending-impact').value;
            approvePendingUpdate(id, impact);
        });
        row.querySelector('.pa-pending-reject-btn').addEventListener('click', () => rejectPendingUpdate(id));
    });
}

async function approvePendingUpdate(id, impact) {
    const { error } = await sb.from('prediction_ticket_updates').update({ status: 'approved', impact }).eq('id', id);
    if (error) { alert('Failed to approve: ' + error.message); return; }
    loadPendingUpdates();
    const currentTicket = document.getElementById('pa-update-ticket-select')?.value;
    if (currentTicket) loadTicketUpdates(currentTicket);
}

async function rejectPendingUpdate(id) {
    if (!confirm('Reject and discard this draft?')) return;
    const { error } = await sb.from('prediction_ticket_updates').delete().eq('id', id);
    if (error) { alert('Failed to reject: ' + error.message); return; }
    loadPendingUpdates();
}

// ------------------------------------------------------------
// Per-ticket history of already-approved updates.
// ------------------------------------------------------------
async function loadTicketUpdates(ticketId) {
    const list = document.getElementById('pa-update-list');
    if (!ticketId) { list.innerHTML = ''; return; }
    list.innerHTML = `<p class="tab-hint">Loading updates...</p>`;

    const { data, error } = await sb
        .from('prediction_ticket_updates')
        .select('*')
        .eq('ticket_id', ticketId)
        .eq('status', 'approved')
        .order('created_at', { ascending: false });

    if (error) {
        list.innerHTML = `<p class="tab-hint" style="color:var(--accent-red);">Failed to load: ${escapeHtml(error.message)}</p>`;
        return;
    }
    if (!data || !data.length) {
        list.innerHTML = `<p class="tab-hint">No approved updates for this ticket yet.</p>`;
        return;
    }

    list.innerHTML = data.map(u => {
        const meta = PA_IMPACT_META[u.impact] || PA_IMPACT_META.neutral;
        return `
        <div data-update-id="${u.id}" style="display:flex;justify-content:space-between;gap:12px;padding:10px 0;border-bottom:1px solid var(--border-color);">
            <div>
                <div style="font-size:0.7rem;color:var(--text-muted);font-family:var(--font-mono);">${new Date(u.created_at).toLocaleString()} · <span style="color:${meta.color};">${meta.label}</span>${u.source === 'bot' ? ' · <span style="color:var(--accent-blue);">Bot</span>' : ''}</div>
                <div style="font-size:0.88rem;color:var(--text-secondary);margin-top:2px;">${escapeHtml(u.note)}</div>
            </div>
            <button class="btn-danger-small pa-update-delete-btn" style="height:fit-content;">Delete</button>
        </div>`;
    }).join('');

    list.querySelectorAll('.pa-update-delete-btn').forEach(btn => {
        btn.addEventListener('click', (e) => {
            const row = e.target.closest('[data-update-id]');
            deleteTicketUpdate(row.dataset.updateId, ticketId);
        });
    });
}

async function postTicketUpdate() {
    const select = document.getElementById('pa-update-ticket-select');
    const textarea = document.getElementById('pa-update-note');
    const impactSelect = document.getElementById('pa-update-impact');
    const status = document.getElementById('pa-update-status');
    const ticketId = select.value;
    const note = textarea.value.trim();
    const impact = impactSelect.value;

    if (!ticketId) { status.textContent = 'Pick a ticket first.'; return; }
    if (!note) { status.textContent = 'Write an update first.'; return; }

    status.textContent = 'Posting...';
    const { error } = await sb.from('prediction_ticket_updates').insert({
        ticket_id: ticketId, note, impact, status: 'approved', source: 'admin'
    });

    if (error) {
        status.textContent = `Failed: ${error.message}`;
        return;
    }
    status.textContent = 'Posted';
    textarea.value = '';
    setTimeout(() => { status.textContent = ''; }, 2500);
    loadTicketUpdates(ticketId);
}

async function deleteTicketUpdate(updateId, ticketId) {
    if (!confirm('Delete this update?')) return;
    const { error } = await sb.from('prediction_ticket_updates').delete().eq('id', updateId);
    if (error) { alert('Failed to delete: ' + error.message); return; }
    loadTicketUpdates(ticketId);
}

// ============================================================
// 🌍 EVENT FORECASTS — AI-researched election/event trackers.
// Admin seeds a request (country/type/name) -> bot researches it on its
// own schedule -> admin reviews and publishes. The bot never publishes.
// ============================================================
function efGetEffectiveCountry() {
    const sel = document.getElementById('ef-form-country');
    return sel.value === '__custom__' ? document.getElementById('ef-form-country-custom').value.trim() : sel.value;
}
function efGetEffectiveType() {
    const sel = document.getElementById('ef-form-type');
    return sel.value === '__custom__' ? document.getElementById('ef-form-type-custom').value.trim() : sel.value;
}

function initEventForecastForm() {
    const postBtn = document.getElementById('ef-post-btn');
    if (postBtn.dataset.wired) {
        loadPendingForecasts();
        loadPublishedForecasts();
        return; // avoid double-binding on repeat tab visits
    }
    postBtn.dataset.wired = 'true';

    document.getElementById('ef-form-country').addEventListener('change', (e) => {
        document.getElementById('ef-form-country-custom').style.display = e.target.value === '__custom__' ? 'block' : 'none';
    });
    document.getElementById('ef-form-type').addEventListener('change', (e) => {
        document.getElementById('ef-form-type-custom').style.display = e.target.value === '__custom__' ? 'block' : 'none';
    });
    postBtn.addEventListener('click', postEventForecastRequest);

    loadPendingForecasts();
    loadPublishedForecasts();
}

async function postEventForecastRequest() {
    const country = efGetEffectiveCountry();
    const eventType = efGetEffectiveType();
    const eventName = document.getElementById('ef-form-name').value.trim();
    const statusEl = document.getElementById('ef-form-status');

    if (!country || !eventType || !eventName) {
        statusEl.textContent = 'Fill in country, event type, and event name.';
        statusEl.style.color = '#ef4444';
        return;
    }

    statusEl.textContent = 'Posting...';
    statusEl.style.color = 'var(--text-muted)';

    const { data: { user } } = await sb.auth.getUser();
    const { error } = await sb.from('event_forecasts').insert({
        country, event_type: eventType, event_name: eventName,
        status: 'pending', created_by: user?.email || null
    });

    if (error) {
        statusEl.textContent = 'Failed: ' + error.message;
        statusEl.style.color = '#ef4444';
        return;
    }

    statusEl.textContent = 'Posted. The bot will pick this up on its next research cycle.';
    statusEl.style.color = '#00d4aa';
    document.getElementById('ef-form-name').value = '';
    loadPendingForecasts();
}

async function loadPendingForecasts() {
    const wrap = document.getElementById('ef-pending-list');
    const { data, error } = await sb
        .from('event_forecasts')
        .select('*, event_forecast_segments(*), event_forecast_regions(*), event_forecast_demographics(*)')
        .in('status', ['pending', 'ready_for_review', 'insufficient_data'])
        .order('created_at', { ascending: false });

    if (error) { wrap.innerHTML = `<p class="tab-hint" style="color:var(--accent-red);">Failed to load: ${escapeHtml(error.message)}</p>`; return; }
    if (!data || !data.length) { wrap.innerHTML = `<p class="tab-hint">Nothing pending. Post a request above to get started.</p>`; return; }

    wrap.innerHTML = data.map(f => {
        if (f.status === 'insufficient_data') {
            // The bot tried and gave up: it couldn't find real, verifiable
            // data after several attempts (common for hypothetical/
            // speculative scenarios with no actual polling or odds). Shown
            // distinctly so this doesn't look identical to "just queued
            // and waiting" — it needs a human decision, not more retries.
            return `
            <div style="border:1px solid rgba(239,68,68,0.4);border-radius:8px;padding:12px 14px;margin-bottom:10px;display:flex;justify-content:space-between;align-items:center;">
                <div>
                    <div style="font-size:0.7rem;color:var(--text-muted);">${escapeHtml(f.country)} · ${escapeHtml(f.event_type)}</div>
                    <div style="font-size:0.9rem;font-weight:600;">${escapeHtml(f.event_name)}</div>
                    <div style="font-size:0.72rem;color:#ef4444;margin-top:4px;"><i class="fa-solid fa-triangle-exclamation"></i> Bot couldn't find real data after ${f.research_attempts || 'several'} attempts. Likely too speculative/no polling exists yet.</div>
                </div>
                <div style="display:flex;gap:8px;">
                    <button class="btn-primary-small" style="background:transparent;border:1px solid var(--border-color);" onclick="reresearchEventForecast(${f.id})"><i class="fa-solid fa-rotate"></i> Retry</button>
                    <button class="btn-danger-small" onclick="deleteEventForecast(${f.id})">Delete</button>
                </div>
            </div>`;
        }
        if (f.status === 'pending') {
            return `
            <div style="border:1px solid var(--border-color);border-radius:8px;padding:12px 14px;margin-bottom:10px;display:flex;justify-content:space-between;align-items:center;">
                <div>
                    <div style="font-size:0.7rem;color:var(--text-muted);">${escapeHtml(f.country)} · ${escapeHtml(f.event_type)}</div>
                    <div style="font-size:0.9rem;font-weight:600;">${escapeHtml(f.event_name)}</div>
                    <div style="font-size:0.72rem;color:#f0b90b;margin-top:4px;"><i class="fa-solid fa-clock"></i> Waiting for the bot's next research cycle${f.research_attempts ? ` (attempt ${f.research_attempts + 1})` : ''}</div>
                </div>
                <button class="btn-danger-small" onclick="deleteEventForecast(${f.id})">Delete</button>
            </div>`;
        }
        // ready_for_review — full editable draft
        const segments = (f.event_forecast_segments || []).sort((a, b) => b.value_pct - a.value_pct);
        const regions = f.event_forecast_regions || [];
        const demographics = f.event_forecast_demographics || [];
        return `
        <div data-forecast-id="${f.id}" style="border:1px solid rgba(0,212,170,0.35);border-radius:8px;padding:14px 16px;margin-bottom:12px;">
            <div style="font-size:0.7rem;color:var(--text-muted);">${escapeHtml(f.country)} · ${escapeHtml(f.event_type)} · researched ${f.researched_at ? new Date(f.researched_at).toLocaleString() : 'N/A'}</div>
            <div style="font-size:0.9rem;font-weight:600;margin-bottom:8px;">${escapeHtml(f.event_name)}</div>

            <label class="ad-field-label">Headline Stat</label>
            <input type="text" class="input-field ef-edit-headline" style="width:100%;" value="${escapeHtml(f.headline_stat || '')}">

            <label class="ad-field-label">Summary</label>
            <textarea class="ad-html-override ef-edit-summary" style="width:100%;">${escapeHtml(f.summary || '')}</textarea>

            <label class="ad-field-label">Segments (ranked breakdown — unit count/label are optional, e.g. 52 / seats)</label>
            <div class="ef-edit-segments">
                ${segments.map(s => `
                    <div style="display:flex;gap:6px;margin-bottom:6px;align-items:center;flex-wrap:wrap;" data-segment-id="${s.id}">
                        <input type="text" class="input-field ef-seg-label" style="flex:2;min-width:110px;" value="${escapeHtml(s.label)}">
                        <input type="number" step="0.1" class="input-field ef-seg-pct" style="flex:1;min-width:60px;" value="${s.value_pct}">
                        <span style="font-size:0.7rem;color:var(--text-muted);">%</span>
                        <input type="number" class="input-field ef-seg-unit-count" style="flex:1;min-width:60px;" placeholder="units" value="${s.unit_count ?? ''}">
                        <input type="text" class="input-field ef-seg-unit-label" style="flex:1;min-width:70px;" placeholder="e.g. seats" value="${escapeHtml(s.unit_label || '')}">
                        <button type="button" class="btn-danger-small ef-seg-remove-btn">✕</button>
                    </div>`).join('')}
            </div>
            <button type="button" class="btn-primary-small ef-add-segment-btn" style="margin-top:4px;"><i class="fa-solid fa-plus"></i> Add Segment</button>

            <div style="margin-top:14px;padding:10px 12px;border:1px dashed var(--border-color);border-radius:6px;">
                <div style="font-size:0.72rem;color:var(--text-muted);">
                    <i class="fa-solid fa-map"></i> ${regions.length} region${regions.length === 1 ? '' : 's'} for the map/breakdown
                    &nbsp;·&nbsp;
                    <i class="fa-solid fa-people-group"></i> ${demographics.length} demographic split${demographics.length === 1 ? '' : 's'}
                </div>
                ${regions.length || demographics.length ? `<div style="font-size:0.7rem;color:var(--text-muted);margin-top:6px;">Bot-generated, not editable here yet — spot-check on the published page and delete/requeue this forecast if something looks off.</div>` : ''}
                ${regions.length ? `<div style="font-size:0.72rem;margin-top:6px;">${regions.slice(0, 6).map(r => `${escapeHtml(r.region_name)}: ${escapeHtml(r.leading_label)} ${Math.round(r.leading_pct)}%`).join(' · ')}${regions.length > 6 ? ` · +${regions.length - 6} more` : ''}</div>` : ''}
                ${demographics.length ? `<div style="font-size:0.72rem;margin-top:6px;">${demographics.slice(0, 6).map(d => `${escapeHtml(d.group_label)} → ${escapeHtml(d.party_label)} ${Math.round(d.group_pct)}%`).join(' · ')}${demographics.length > 6 ? ` · +${demographics.length - 6} more` : ''}</div>` : ''}
            </div>

            ${f.source_notes ? `<p class="tab-hint" style="margin-top:10px;"><i class="fa-solid fa-magnifying-glass"></i> Bot's research notes: ${escapeHtml(f.source_notes)}</p>` : ''}

            <div style="margin-top:14px;display:flex;gap:10px;">
                <button class="btn-primary-small ef-publish-btn"><i class="fa-solid fa-check"></i> Publish</button>
                <button class="btn-primary-small ef-reresearch-btn" style="background:transparent;border:1px solid var(--border-color);"><i class="fa-solid fa-rotate"></i> Re-research</button>
                <button class="btn-danger-small ef-delete-btn">Delete</button>
            </div>
        </div>`;
    }).join('');

    // Wire up the ready_for_review cards
    wrap.querySelectorAll('[data-forecast-id]').forEach(card => {
        const id = card.dataset.forecastId;
        card.querySelector('.ef-publish-btn').addEventListener('click', () => publishEventForecast(id, card));
        card.querySelector('.ef-reresearch-btn').addEventListener('click', () => reresearchEventForecast(id));
        card.querySelector('.ef-delete-btn').addEventListener('click', () => deleteEventForecast(id));
        card.querySelector('.ef-add-segment-btn').addEventListener('click', () => {
            const row = document.createElement('div');
            row.style.cssText = 'display:flex;gap:6px;margin-bottom:6px;align-items:center;flex-wrap:wrap;';
            row.dataset.segmentId = ''; // new, not yet saved
            row.innerHTML = `
                <input type="text" class="input-field ef-seg-label" style="flex:2;min-width:110px;" placeholder="Label">
                <input type="number" step="0.1" class="input-field ef-seg-pct" style="flex:1;min-width:60px;" placeholder="0-100">
                <span style="font-size:0.7rem;color:var(--text-muted);">%</span>
                <input type="number" class="input-field ef-seg-unit-count" style="flex:1;min-width:60px;" placeholder="units">
                <input type="text" class="input-field ef-seg-unit-label" style="flex:1;min-width:70px;" placeholder="e.g. seats">
                <button type="button" class="btn-danger-small ef-seg-remove-btn">✕</button>`;
            row.querySelector('.ef-seg-remove-btn').addEventListener('click', () => row.remove());
            card.querySelector('.ef-edit-segments').appendChild(row);
        });
        card.querySelectorAll('.ef-seg-remove-btn').forEach(btn => {
            btn.addEventListener('click', () => btn.closest('[data-segment-id]').remove());
        });
    });
}

async function publishEventForecast(id, card) {
    const headline = card.querySelector('.ef-edit-headline').value.trim();
    const summary = card.querySelector('.ef-edit-summary').value.trim();
    const segmentRows = [...card.querySelectorAll('.ef-edit-segments > div')];

    if (!headline || !summary || segmentRows.length < 1) {
        alert('Fill in the headline, summary, and at least one segment before publishing.');
        return;
    }

    // Save edits first: update the forecast row, then replace all segments
    // wholesale (delete + re-insert) since rows can be added/removed freely.
    const { error: updateErr } = await sb.from('event_forecasts').update({
        headline_stat: headline, summary
    }).eq('id', id);
    if (updateErr) { alert('Failed to save edits: ' + updateErr.message); return; }

    await sb.from('event_forecast_segments').delete().eq('forecast_id', id);
    const newSegments = segmentRows.map((row, i) => {
        const unitCountRaw = row.querySelector('.ef-seg-unit-count').value.trim();
        const unitLabelRaw = row.querySelector('.ef-seg-unit-label').value.trim();
        return {
            forecast_id: id,
            label: row.querySelector('.ef-seg-label').value.trim(),
            value_pct: Number(row.querySelector('.ef-seg-pct').value) || 0,
            unit_count: unitCountRaw ? Number(unitCountRaw) : null,
            unit_label: unitLabelRaw || null,
            display_order: i
        };
    }).filter(s => s.label);

    if (newSegments.length) {
        const { error: segErr } = await sb.from('event_forecast_segments').insert(newSegments);
        if (segErr) { alert('Failed to save segments: ' + segErr.message); return; }
    }

    const { error: pubErr } = await sb.from('event_forecasts').update({
        status: 'published', published_at: new Date().toISOString()
    }).eq('id', id);
    if (pubErr) { alert('Failed to publish: ' + pubErr.message); return; }

    showToast('Forecast published. Now live on the Prediction Arena page.');
    loadPendingForecasts();
    loadPublishedForecasts();
}

async function deleteEventForecast(id) {
    if (!confirm('Delete this forecast? This cannot be undone.')) return;
    const { error } = await sb.from('event_forecasts').delete().eq('id', id);
    if (error) { alert('Failed to delete: ' + error.message); return; }
    loadPendingForecasts();
    loadPublishedForecasts();
}

async function unpublishEventForecast(id) {
    const { error } = await sb.from('event_forecasts').update({ status: 'ready_for_review' }).eq('id', id);
    if (error) { alert('Failed: ' + error.message); return; }
    loadPendingForecasts();
    loadPublishedForecasts();
}

async function reresearchEventForecast(id, isLive) {
    const warning = isLive
        ? 'This takes it OFFLINE (it stops showing on the site) until the bot re-researches it and you publish the refreshed version. Continue?'
        : "Send this back to the bot for a fresh research pass? It'll disappear from this review list until the bot picks it up again (roughly once a day).";
    if (!confirm(warning)) return;
    const { error } = await sb.from('event_forecasts').update({ status: 'pending', research_attempts: 0 }).eq('id', id);
    if (error) { alert('Failed: ' + error.message); return; }
    showToast('Queued for re-research.');
    loadPendingForecasts();
    loadPublishedForecasts();
}

async function loadPublishedForecasts() {
    const wrap = document.getElementById('ef-published-list');
    const { data, error } = await sb.from('event_forecasts').select('*').eq('status', 'published').order('published_at', { ascending: false });

    if (error) { wrap.innerHTML = `<p class="tab-hint" style="color:var(--accent-red);">Failed to load: ${escapeHtml(error.message)}</p>`; return; }
    if (!data || !data.length) { wrap.innerHTML = `<p class="tab-hint">Nothing published yet.</p>`; return; }

    wrap.innerHTML = data.map(f => `
        <div style="border:1px solid var(--border-color);border-radius:8px;padding:12px 14px;margin-bottom:10px;display:flex;justify-content:space-between;align-items:center;">
            <div>
                <div style="font-size:0.7rem;color:var(--text-muted);">${escapeHtml(f.country)} · Published ${new Date(f.published_at).toLocaleString()}</div>
                <div style="font-size:0.9rem;font-weight:600;">${escapeHtml(f.event_name)}</div>
                <div style="font-size:0.82rem;color:#00d4aa;margin-top:4px;">${escapeHtml(f.headline_stat || '')}</div>
            </div>
            <div style="display:flex;gap:8px;">
                <button class="btn-primary-small" onclick="unpublishEventForecast(${f.id})">Unpublish</button>
                <button class="btn-primary-small" style="background:transparent;border:1px solid var(--border-color);" onclick="reresearchEventForecast(${f.id}, true)"><i class="fa-solid fa-rotate"></i> Re-research</button>
                <button class="btn-danger-small" onclick="deleteEventForecast(${f.id})">Delete</button>
            </div>
        </div>`).join('');
}


async function postPredictionTicket() {
    const type = paGetTicketType();
    const category = paGetEffectiveCategory();
    const isBotCat = paIsBotCategory(category);
    const asset = document.getElementById('pa-form-asset').value.trim();
    const direction = document.getElementById('pa-form-direction').value;
    const targetRaw = document.getElementById('pa-form-target').value;
    const resolvesRaw = document.getElementById('pa-form-resolves').value;
    const question = document.getElementById('pa-form-question').value.trim();
    const statusEl = document.getElementById('pa-form-status');
    const optionValues = type === 'multi' ? paGetOptionValues() : [];

    if (!category || !resolvesRaw || !question) {
        statusEl.textContent = 'Fill in category, resolve date, and the question.';
        statusEl.style.color = '#ef4444';
        return;
    }
    if (type !== 'multi' && !asset) {
        statusEl.textContent = 'Fill in the subject/asset.';
        statusEl.style.color = '#ef4444';
        return;
    }
    if (type === 'binary' && isBotCat && !targetRaw) {
        statusEl.textContent = 'Fill in the target price for a bot-analyzed category.';
        statusEl.style.color = '#ef4444';
        return;
    }
    if (type === 'multi' && optionValues.length < 2) {
        statusEl.textContent = 'Add at least 2 options.';
        statusEl.style.color = '#ef4444';
        return;
    }

    const usesPriceFields = type === 'binary' && isBotCat;
    const payload = {
        question,
        category,
        asset: type === 'multi' ? '' : asset,
        ticket_type: type,
        target_price: usesPriceFields ? Number(targetRaw) : null,
        direction: usesPriceFields ? direction : null,
        resolves_at: new Date(resolvesRaw).toISOString(),
        status: 'open',
        source: 'admin',
        yes_votes: 0,
        no_votes: 0,
        // Only a binary ticket under a bot-analyzed category can ever get
        // an automatic AI call from the price bot — Up/Down and Multi are
        // never bot-analyzable, regardless of category, so they need the
        // manual AI fields below just like a fully manual category would.
        bot_excluded: !usesPriceFields
    };

    if (!usesPriceFields) {
        // Multi-Option stores the AI's picked option LABEL directly in
        // ai_prediction (it's a free-text column already) — the frontend
        // matches a ticket_ticket_options.label against this string to
        // decide which row gets the "AI Pick" highlight for Premium users.
        const manualVerdict = type === 'multi'
            ? document.getElementById('pa-form-manual-ai-option').value
            : document.getElementById('pa-form-manual-verdict').value;
        const manualConfidence = document.getElementById('pa-form-manual-confidence').value;
        const manualReasoning = document.getElementById('pa-form-manual-reasoning').value.trim();
        if (manualVerdict) payload.ai_prediction = manualVerdict;
        if (manualConfidence) payload.ai_confidence = Number(manualConfidence);
        if (manualReasoning) payload.ai_reasoning = manualReasoning;
    }

    statusEl.textContent = 'Posting...';
    statusEl.style.color = 'var(--text-muted)';

    const { data, error } = await sb.from('prediction_tickets').insert(payload).select().single();

    if (error) {
        statusEl.textContent = 'Failed: ' + error.message;
        statusEl.style.color = '#ef4444';
        showToast('Failed to post ticket: ' + error.message, true);
        return;
    }

    if (type === 'multi') {
        const optionRows = optionValues.map((label, i) => ({ ticket_id: data.id, label, display_order: i }));
        const { error: optError } = await sb.from('prediction_ticket_options').insert(optionRows);
        if (optError) {
            statusEl.textContent = 'Ticket posted, but options failed: ' + optError.message;
            statusEl.style.color = '#ef4444';
            showToast('Ticket posted, but adding options failed: ' + optError.message, true);
            return;
        }
    }

    showToast("Ticket posted. Live on site now. AI verdict fills in on the bot's next turn.");
    logAction('prediction_ticket_added', asset || question, { question, ticket_type: type });
    statusEl.textContent = 'Posted ✅';
    statusEl.style.color = '#00d4aa';

    document.getElementById('pa-form-type').value = 'binary';
    document.getElementById('pa-form-category').value = 'Crypto';
    document.getElementById('pa-form-category-custom').value = '';
    document.getElementById('pa-form-asset').value = '';
    document.getElementById('pa-form-target').value = '';
    document.getElementById('pa-form-resolves').value = paDefaultResolvesAt();
    document.getElementById('pa-form-question').value = '';
    document.getElementById('pa-form-manual-verdict').value = '';
    document.getElementById('pa-form-manual-ai-option').value = '';
    document.getElementById('pa-form-manual-confidence').value = '';
    document.getElementById('pa-form-manual-reasoning').value = '';
    document.getElementById('pa-multi-options-list').innerHTML = '';
    paQuestionManuallyEdited = false;
    paSyncTicketType();

    refreshPredictionsList();
}

async function deletePredictionTicket(id, row) {
    if (!confirm('Delete this ticket? This cannot be undone.')) return;
    const { error } = await sb.from('prediction_tickets').delete().eq('id', id);
    if (error) { showToast('Failed to delete: ' + error.message, true); return; }
    if (row) row.remove();
    showToast('Ticket deleted.');
    logAction('prediction_ticket_deleted', String(id));
}

async function resolvePredictionTicket(id, outcome, row) {
    if (!confirm(`Mark this ticket resolved as ${outcome.toUpperCase()}? This cannot be undone.`)) return;
    const { data, error } = await sb.rpc('resolve_prediction_ticket', {
        p_ticket_id: Number(id),
        p_outcome: outcome
    });
    if (error) { showToast('Failed to resolve: ' + error.message, true); return; }
    if (!data) { showToast('Nothing changed. Ticket may not exist anymore.', true); return; }
    showToast(`Ticket resolved as ${outcome.toUpperCase()}.`);
    logAction('prediction_ticket_resolved', String(id), { outcome });
    refreshPredictionsList();
}

// Recommended dimensions per slot — based on each container's actual CSS
// width. Images use max-width:100% (never stretched up, only shrunk down),
// so undersized uploads will look small instead of filling the space.
// Popup-type slots get their own hint regardless of slot_key, since a
// center-screen overlay wants a portrait/square shape, not a wide banner.
const AD_SLOT_SIZE_HINTS = {
    sidebar_bottom: 'Recommended: 220 × 100px (sidebar is 260px wide; short height keeps the nav menu from being pushed down)',
    dashboard_top: 'Recommended: 1200 × 150px (wide banner, scales down on smaller screens automatically)',
    newsfeed_top: 'Recommended: 1140 × 150px (same as Dashboard, slightly narrower due to extra inner padding)',
    prediction_arena_top: 'Recommended: 1140 × 150px (sits just under the hero stats, above the resolved-tickets ticker)',
    prediction_arena_bottom: 'Recommended: 1140 × 150px (sits below the ticket grid, above the footer)',

    // ---- Blog index (blog.html) ----
    blog_index_top: 'Recommended: 1140 × 150px (full-width strip between the category filters and the first row of cards)',
    blog_index_mid: 'Recommended: 1140 × 120px (sits inside the card grid, after the 6th card — i.e. between the 2nd and 3rd row. Keep it shorter than the top banner so it reads as a divider, not a second hero)',
    blog_index_left_rail: 'Recommended: 160 × 600px (wide skyscraper, portrait). Fixed to the left gutter and only shown on screens 1560px and wider — on anything narrower there is no empty gutter, so it stays hidden rather than covering the articles.',
    blog_index_right_rail: 'Recommended: 160 × 600px (wide skyscraper, portrait). Fixed to the right gutter, same 1560px minimum as the left rail.',

    // ---- Article pages (blog/<slug>.html) ----
    blog_article_left_rail: 'Recommended: 160 × 600px (wide skyscraper, portrait). Left gutter, desktop only (1560px+).',
    blog_article_right_rail: 'Recommended: 160 × 600px (wide skyscraper, portrait). Right gutter, desktop only (1560px+).',
    blog_article_inline: 'Recommended: 680 × 140px (the article column is 720px wide with 680px of usable space). Drops in just above the article\'s 2nd section heading, which is inside the free-to-read part, so every reader sees it — paywalled or not.',
    blog_article_bottom: 'Recommended: 680 × 200px. Sits at the very end of the article, after the References block. Since the reader has finished, a taller creative is fine here.',
};
const AD_POPUP_SIZE_HINT = 'Recommended: 480 × 600px portrait, or 480 × 480px square. This renders as a closeable center-screen overlay (not inline in the page), so a wide banner shape will look wrong here — go portrait or square. Shows once per visitor session by default (see Behaviour below).';
const AD_TOAST_SIZE_HINT = 'Recommended: 340 × 140px, or 340 × 200px if the creative has a headline and a button. This slides in from a screen corner at 340px wide — small and landscape. Anything taller than about 240px starts to feel like a takeover on a laptop screen. On phones it stretches edge to edge and lifts above the cookie bar.';
function adSizeHintFor(slotKey, displayType) {
    if (displayType === 'popup') return AD_POPUP_SIZE_HINT;
    if (displayType === 'corner_toast') return AD_TOAST_SIZE_HINT;
    return AD_SLOT_SIZE_HINTS[(slotKey || '').trim()]
        || 'Recommended: 1200 × 150px for a full-width placement, or 220 × 100px if this sits in the sidebar. Depends on where the container is in the page.';
}

// Every slot key the site itself knows how to render, grouped by where it
// lives, so a new slot can be created from a dropdown instead of a typed
// key. A typo in a hand-typed key produces a slot that saves fine and then
// never appears anywhere, which is painful to debug — this removes that.
// Blog keys must stay in sync with SLOT_MOUNTS in blog-ads.js.
const AD_KNOWN_SLOTS = [
    { group: 'Blog index (blog.html)', items: [
        { key: 'blog_index_top',        name: 'Blog Index — Top Banner',    type: 'banner' },
        { key: 'blog_index_mid',        name: 'Blog Index — Between Rows',  type: 'banner' },
        { key: 'blog_index_left_rail',  name: 'Blog Index — Left Rail',     type: 'banner' },
        { key: 'blog_index_right_rail', name: 'Blog Index — Right Rail',    type: 'banner' },
        { key: 'blog_index_popup',      name: 'Blog Index — Center Popup',  type: 'popup' },
        { key: 'blog_index_corner',     name: 'Blog Index — Corner Message', type: 'corner_toast' },
    ]},
    { group: 'Blog articles (every post page)', items: [
        { key: 'blog_article_inline',     name: 'Article — In-Body Banner',   type: 'banner' },
        { key: 'blog_article_bottom',     name: 'Article — Bottom Banner',    type: 'banner' },
        { key: 'blog_article_left_rail',  name: 'Article — Left Rail',        type: 'banner' },
        { key: 'blog_article_right_rail', name: 'Article — Right Rail',       type: 'banner' },
        { key: 'blog_article_popup',      name: 'Article — Center Popup',     type: 'popup' },
        { key: 'blog_article_corner',     name: 'Article — Corner Message',   type: 'corner_toast' },
    ]},
    { group: 'Terminal & Prediction Arena', items: [
        { key: 'dashboard_top',           name: 'Dashboard Top Banner',       type: 'banner' },
        { key: 'newsfeed_top',            name: 'News Feed Top Banner',       type: 'banner' },
        { key: 'sidebar_bottom',          name: 'Sidebar Bottom',             type: 'banner' },
        { key: 'prediction_arena_top',    name: 'Prediction Arena — Top',     type: 'banner' },
        { key: 'prediction_arena_bottom', name: 'Prediction Arena — Bottom',  type: 'banner' },
    ]},
];

// Ready-made creatives for promoting SaPEX itself in any slot that has no
// paying advertiser. Each one fills the Custom HTML override box, so it
// needs no artwork at all and restyles itself for rails, popups and toasts.
const AD_HOUSE_PROMOS = {
    trial: {
        label: 'Free trial',
        html: `<a class="sapex-house-ad" href="https://www.sapexnexus.com/app.html">
  <span class="sapex-house-ad__icon"><i class="fa-solid fa-bolt"></i></span>
  <span class="sapex-house-ad__text"><strong>Trade with the terminal open</strong><span>Live signals, geopolitical risk flags and the Prediction Arena in one dashboard.</span></span>
  <span class="sapex-house-ad__cta">Start free trial</span>
</a>`
    },
    arena: {
        label: 'Prediction Arena',
        html: `<a class="sapex-house-ad" href="https://www.sapexnexus.com/app.html#arena">
  <span class="sapex-house-ad__icon"><i class="fa-solid fa-chess-knight"></i></span>
  <span class="sapex-house-ad__text"><strong>Every call, scored in public</strong><span>Open tickets, resolved outcomes and a running hit rate. Nothing quietly deleted.</span></span>
  <span class="sapex-house-ad__cta">Open the Arena</span>
</a>`
    },
    signals: {
        label: 'Signals feed',
        html: `<a class="sapex-house-ad" href="https://www.sapexnexus.com/app.html#signals">
  <span class="sapex-house-ad__icon"><i class="fa-solid fa-satellite-dish"></i></span>
  <span class="sapex-house-ad__text"><strong>Signals before the headline</strong><span>The same feed these articles are written from, updated through the trading day.</span></span>
  <span class="sapex-house-ad__cta">See the feed</span>
</a>`
    },
    telegram: {
        label: 'Telegram channel',
        html: `<a class="sapex-house-ad" href="https://t.me/sapexnexus_updates">
  <span class="sapex-house-ad__icon"><i class="fa-brands fa-telegram"></i></span>
  <span class="sapex-house-ad__text"><strong>Free signals on Telegram</strong><span>Daily updates and alerts, no account needed.</span></span>
  <span class="sapex-house-ad__cta">Join the channel</span>
</a>`
    },
    upgrade: {
        label: 'Upgrade to Pro',
        html: `<a class="sapex-house-ad" href="https://www.sapexnexus.com/app.html#pricing">
  <span class="sapex-house-ad__icon"><i class="fa-solid fa-crown"></i></span>
  <span class="sapex-house-ad__text"><strong>Read every article in full</strong><span>Basic, Pro and Premium members get the whole archive with nothing gated.</span></span>
  <span class="sapex-house-ad__cta">See plans</span>
</a>`
    }
};

// Behaviour panel — only meaningful for the three slot types that interrupt
// the reader (popup, popup collage, corner message). Banners and rails just
// sit in the page, so the whole block stays hidden for them.
const AD_TIMED_TYPES = ['popup', 'popup_collage', 'corner_toast'];

function adBehaviourFieldsHtml(ad) {
    let c = ad.config;
    if (typeof c === 'string') { try { c = JSON.parse(c); } catch (e) { c = null; } }
    c = (c && typeof c === 'object') ? c : {};
    ad.config = c; // normalised here so the hide_for_paid checkbox below reads the same object
    const show = AD_TIMED_TYPES.includes(ad.display_type || 'banner');
    const freq = c.frequency || 'session';
    const pos = c.position || 'bottom-right';
    const delay = (c.delay_seconds !== undefined && c.delay_seconds !== null) ? c.delay_seconds : ((ad.display_type === 'corner_toast') ? 15 : 8);
    const autoClose = (c.auto_close_seconds !== undefined && c.auto_close_seconds !== null) ? c.auto_close_seconds : ((ad.display_type === 'corner_toast') ? 20 : 0);
    return `
    <div class="ad-behaviour-fields" style="${show ? '' : 'display:none;'}margin-top:14px;padding-top:14px;border-top:1px dashed var(--border-color);">
        <label class="ad-field-label" style="margin-top:0;">Behaviour</label>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
            <div>
                <label class="ad-field-label">Show after (seconds)</label>
                <input type="number" min="0" max="300" class="input-field ad-delay" value="${Number(delay)}">
            </div>
            <div>
                <label class="ad-field-label">Auto-close after (0 = never)</label>
                <input type="number" min="0" max="300" class="input-field ad-autoclose" value="${Number(autoClose)}">
            </div>
            <div>
                <label class="ad-field-label">Show again</label>
                <select class="input-field ad-frequency">
                    <option value="session" ${freq === 'session' ? 'selected' : ''}>Once per visit</option>
                    <option value="day" ${freq === 'day' ? 'selected' : ''}>Once per day</option>
                    <option value="always" ${freq === 'always' ? 'selected' : ''}>Every page view</option>
                </select>
            </div>
            <div class="ad-position-wrap" style="${(ad.display_type === 'corner_toast') ? '' : 'display:none;'}">
                <label class="ad-field-label">Corner</label>
                <select class="input-field ad-position">
                    <option value="bottom-right" ${pos === 'bottom-right' ? 'selected' : ''}>Bottom right</option>
                    <option value="bottom-left" ${pos === 'bottom-left' ? 'selected' : ''}>Bottom left</option>
                    <option value="top-right" ${pos === 'top-right' ? 'selected' : ''}>Top right</option>
                    <option value="top-left" ${pos === 'top-left' ? 'selected' : ''}>Top left</option>
                </select>
            </div>
        </div>
    </div>`;
}

// The 11 tiles of a "Popup Collage" ad: one main image (the actual
// clickable offer, using the same Click-through Link field as every
// other display type) surrounded by 10 purely decorative tiles that
// animate into place around it. Sizes are proportional to a 900×600
// reference canvas — the popup box itself scales down responsively,
// but uploading at roughly these proportions keeps every tile sharp.
const AD_COLLAGE_TILES = [
    { key: 'main',         label: 'Main Pose (the offer — uses Click-through Link below)', w: 450, h: 360 },
    { key: 'top_left',     label: 'Top-Left (tall)',      w: 225, h: 300 },
    { key: 'top_mid_a',    label: 'Top-Mid, left piece',  w: 150, h: 120 },
    { key: 'top_mid_b',    label: 'Top-Mid, small piece', w: 150, h: 60 },
    { key: 'top_mid_c',    label: 'Top-Mid, right piece', w: 150, h: 120 },
    { key: 'top_right',    label: 'Top-Right (tall)',     w: 225, h: 300 },
    { key: 'left_small',   label: 'Left, small piece',    w: 225, h: 120 },
    { key: 'left_tall',    label: 'Left, bottom piece (tall)', w: 225, h: 180 },
    { key: 'right_wide',   label: 'Right, wide piece',    w: 225, h: 180 },
    { key: 'bottom_bar',   label: 'Bottom Bar',           w: 450, h: 60 },
    { key: 'bottom_right', label: 'Bottom-Right piece',   w: 225, h: 120 },
];

// Tracks a chosen-but-not-yet-uploaded File per COLLAGE tile, keyed by "adId:tileKey".
const adPendingCollageFiles = new Map();

function adCollageFieldsHtml(ad) {
    const images = ad.collage_images || {};
    return `
    <div class="ad-collage-fields" style="${(ad.display_type === 'popup_collage') ? '' : 'display:none;'}margin-top:14px;padding-top:14px;border-top:1px dashed var(--border-color);">
        <p class="tab-hint" style="margin-top:0;">11 pieces total: the main offer plus 10 decorative tiles that fly in and settle around it. Leave any tile blank to skip it — the layout collapses gracefully around missing pieces. On phones, only the main piece shows (the surrounding collage is desktop/tablet only).</p>
        ${AD_COLLAGE_TILES.map(tile => `
            <div class="ad-collage-tile" data-tile="${tile.key}" style="margin-bottom:14px;">
                <label class="ad-field-label" style="display:block;">${escapeHtml(tile.label)} — ${tile.w} × ${tile.h}px</label>
                <input type="file" accept="image/*" class="input-field ad-collage-file" style="width:100%;">
                <div class="ad-collage-preview" style="margin-top:6px;${images[tile.key] ? '' : 'display:none;'}">
                    <img src="${escapeHtml(images[tile.key] || '')}" alt="" style="max-width:140px;border-radius:6px;display:block;border:1px solid var(--border-color);">
                </div>
                <input type="text" class="input-field ad-collage-url" value="${escapeHtml(images[tile.key] || '')}" placeholder="or paste an image URL" style="width:100%;margin-top:6px;font-size:0.8rem;">
            </div>
        `).join('')}
    </div>`;
}

// Tracks a chosen-but-not-yet-uploaded File per ad card, keyed by ad.id.
const adPendingImageFiles = new Map();

async function adUploadImageIfNeeded(id, slotKey) {
    const rawFile = adPendingImageFiles.get(id);
    if (!rawFile) return undefined; // undefined = no new upload, leave existing image_url untouched
    const file = await blogCompressImage(rawFile, 1600, 0.85); // smaller upload = less storage + egress
    const ext = (file.name.split('.').pop() || 'png').toLowerCase();
    const safeKey = (slotKey || 'ad').replace(/[^a-z0-9_-]/gi, '') || 'ad';
    const path = `ads/${safeKey}-${Date.now()}.${ext}`;
    const { error: uploadError } = await sb.storage.from('blog-images').upload(path, file, { upsert: false, cacheControl: '31536000' });
    if (uploadError) throw new Error('Image upload failed: ' + uploadError.message);
    const { data } = sb.storage.from('blog-images').getPublicUrl(path);
    return data.publicUrl;
}

async function adUploadCollageTilesIfNeeded(id, slotKey, card) {
    const safeKey = (slotKey || 'ad').replace(/[^a-z0-9_-]/gi, '') || 'ad';
    const images = {};
    for (const tile of AD_COLLAGE_TILES) {
        const tileEl = card.querySelector(`.ad-collage-tile[data-tile="${tile.key}"]`);
        const rawTile = adPendingCollageFiles.get(`${id}:${tile.key}`);
        if (rawTile) {
            const file = await blogCompressImage(rawTile, 1200, 0.85);
            const ext = (file.name.split('.').pop() || 'png').toLowerCase();
            const path = `ads/${safeKey}-${tile.key}-${Date.now()}.${ext}`;
            const { error: uploadError } = await sb.storage.from('blog-images').upload(path, file, { upsert: false, cacheControl: '31536000' });
            if (uploadError) throw new Error(`Image upload failed (${tile.label}): ` + uploadError.message);
            const { data } = sb.storage.from('blog-images').getPublicUrl(path);
            images[tile.key] = data.publicUrl;
            tileEl.querySelector('.ad-collage-url').value = data.publicUrl; // reflect the hosted URL back into the field
        } else {
            const pasted = tileEl.querySelector('.ad-collage-url').value.trim();
            if (pasted) images[tile.key] = pasted;
        }
        adPendingCollageFiles.delete(`${id}:${tile.key}`);
    }
    return images;
}

function renderAdsGrid(slots) {
    const grid = document.getElementById('ads-grid');
    if (slots.length === 0) { grid.innerHTML = `<p class="table-empty">No ad slots yet.</p>`; return; }

    grid.innerHTML = slots.map(ad => `
        <div class="ad-card" data-ad-id="${ad.id}" data-slot-key="${escapeHtml(ad.slot_key)}">
            <div class="ad-card-header">
                <div>
                    <h4>${escapeHtml(ad.name || ad.slot_key)}</h4>
                    <span class="ad-key-tag">${escapeHtml(ad.slot_key)}</span>
                </div>
                <label class="toggle-switch">
                    <input type="checkbox" class="ad-active-toggle" ${ad.is_active ? 'checked' : ''}>
                    <span class="toggle-slider"></span>
                </label>
            </div>

            <label class="ad-field-label" style="margin-top:12px;display:block;">Display Type</label>
            <select class="input-field ad-display-type" style="width:220px;">
                <option value="banner" ${ (ad.display_type || 'banner') === 'banner' ? 'selected' : '' }>Banner (inline, in the page)</option>
                <option value="popup" ${ ad.display_type === 'popup' ? 'selected' : '' }>Popup (center-screen, closable)</option>
                <option value="popup_collage" ${ ad.display_type === 'popup_collage' ? 'selected' : '' }>Popup Collage (main + surrounding posts)</option>
                <option value="corner_toast" ${ ad.display_type === 'corner_toast' ? 'selected' : '' }>Corner Message (slides in from a screen corner)</option>
            </select>

            <div class="ad-single-image-fields" style="${ad.display_type === 'popup_collage' ? 'display:none;' : ''}">
                <label class="ad-field-label">Upload Image (from your computer)</label>
                <input type="file" accept="image/*" class="input-field ad-image-file" style="width:100%;">
                <p class="ad-size-hint" style="margin:6px 0 0;font-size:0.78rem;color:var(--text-muted);">${adSizeHintFor(ad.slot_key, ad.display_type || 'banner')}</p>
                <div class="ad-image-preview" style="margin-top:10px;${ad.image_url ? '' : 'display:none;'}">
                    <img src="${escapeHtml(ad.image_url || '')}" alt="" style="max-width:220px;border-radius:8px;display:block;border:1px solid var(--border-color);">
                </div>

                <label class="ad-field-label" style="margin-top:12px;display:block;">Or paste an Image URL</label>
                <input type="text" class="input-field ad-image-url" value="${escapeHtml(ad.image_url || '')}" placeholder="https://...">
            </div>

            ${adCollageFieldsHtml(ad)}

            <label class="ad-field-label">Click-through Link${ad.display_type === 'popup_collage' ? ' (used by the Main Pose tile)' : ''}</label>
            <input type="text" class="input-field ad-link-url" value="${escapeHtml(ad.link_url || '')}" placeholder="https://...">

            ${adBehaviourFieldsHtml(ad)}

            <label class="ad-field-label" style="display:flex;align-items:center;gap:8px;margin-top:12px;">
                <input type="checkbox" class="ad-hide-paid" ${ (ad.config && ad.config.hide_for_paid) ? 'checked' : '' } style="width:auto;margin:0;">
                Hide this from paying members (Basic, Pro, Premium, Trial)
            </label>

            <label class="ad-field-label">Custom HTML override (optional, leave blank to use image+link above)</label>
            <div class="ad-house-promo-row" style="display:flex;align-items:center;gap:8px;margin-bottom:6px;flex-wrap:wrap;">
                <select class="input-field ad-house-promo" style="width:auto;flex:1 1 180px;font-size:0.78rem;">
                    <option value="">Promote SaPEX instead of an advertiser…</option>
                    ${Object.entries(AD_HOUSE_PROMOS).map(([k, v]) => `<option value="${k}">${escapeHtml(v.label)}</option>`).join('')}
                </select>
                <button type="button" class="btn-primary-small ad-house-promo-btn" style="background:transparent;border:1px solid var(--border-color);">Insert</button>
            </div>
            <textarea class="ad-html-override" placeholder="<div>...</div>">${escapeHtml(ad.html_override || '')}</textarea>

            <div class="ad-card-footer">
                <button class="btn-danger-small ad-delete-btn">Delete</button>
                <button class="btn-primary-small ad-preview-btn" style="background:transparent;border:1px solid var(--border-color);"><i class="fa-solid fa-eye"></i> Preview</button>
                <button class="btn-primary-small ad-save-btn"><i class="fa-solid fa-floppy-disk"></i> Save</button>
            </div>
        </div>
    `).join('');

    grid.querySelectorAll('.ad-card').forEach(card => {
        const id = card.dataset.adId;
        const slotKey = card.dataset.slotKey;
        card.querySelector('.ad-save-btn').addEventListener('click', () => saveAdSlot(id, card));
        card.querySelector('.ad-delete-btn').addEventListener('click', () => deleteAdSlot(id, card));
        card.querySelector('.ad-preview-btn').addEventListener('click', () => previewAdSlot(card));
        card.querySelector('.ad-active-toggle').addEventListener('change', () => saveAdSlot(id, card));
        card.querySelector('.ad-display-type').addEventListener('change', (e) => {
            const type = e.target.value;
            card.querySelector('.ad-size-hint').textContent = adSizeHintFor(slotKey, type);
            const isCollage = type === 'popup_collage';
            card.querySelector('.ad-single-image-fields').style.display = isCollage ? 'none' : '';
            card.querySelector('.ad-collage-fields').style.display = isCollage ? '' : 'none';
            card.querySelector('.ad-behaviour-fields').style.display = AD_TIMED_TYPES.includes(type) ? '' : 'none';
            card.querySelector('.ad-position-wrap').style.display = (type === 'corner_toast') ? '' : 'none';
            // Sensible defaults per type — a corner message that waits 8s
            // feels rushed, a center popup that waits 15s is usually missed.
            if (type === 'corner_toast') {
                card.querySelector('.ad-delay').value = 15;
                card.querySelector('.ad-autoclose').value = 20;
            } else if (AD_TIMED_TYPES.includes(type)) {
                card.querySelector('.ad-delay').value = 8;
                card.querySelector('.ad-autoclose').value = 0;
            }
        });
        card.querySelector('.ad-house-promo-btn').addEventListener('click', () => {
            const choice = card.querySelector('.ad-house-promo').value;
            if (!choice || !AD_HOUSE_PROMOS[choice]) { showToast('Pick a promo from the list first.', true); return; }
            card.querySelector('.ad-html-override').value = AD_HOUSE_PROMOS[choice].html;
            showToast('Promo inserted. Preview it, then Save to go live.');
        });
        card.querySelector('.ad-image-file').addEventListener('change', (e) => {
            const file = e.target.files[0];
            if (file) {
                adPendingImageFiles.set(id, file);
                const preview = card.querySelector('.ad-image-preview');
                preview.querySelector('img').src = URL.createObjectURL(file);
                preview.style.display = 'block';
            } else {
                adPendingImageFiles.delete(id);
            }
        });
        card.querySelectorAll('.ad-collage-tile').forEach(tileEl => {
            const tileKey = tileEl.dataset.tile;
            tileEl.querySelector('.ad-collage-file').addEventListener('change', (e) => {
                const file = e.target.files[0];
                if (file) {
                    adPendingCollageFiles.set(`${id}:${tileKey}`, file);
                    const preview = tileEl.querySelector('.ad-collage-preview');
                    preview.querySelector('img').src = URL.createObjectURL(file);
                    preview.style.display = 'block';
                } else {
                    adPendingCollageFiles.delete(`${id}:${tileKey}`);
                }
            });
        });
    });
}

async function saveAdSlot(id, card) {
    const slotKey = card.dataset.slotKey;
    const displayType = card.querySelector('.ad-display-type').value;
    let uploadedUrl;
    try {
        uploadedUrl = await adUploadImageIfNeeded(id, slotKey);
    } catch (e) {
        showToast(e.message, true);
        return;
    }
    if (uploadedUrl) {
        card.querySelector('.ad-image-url').value = uploadedUrl; // reflect the new hosted URL back into the field
    }

    const payload = {
        display_type: displayType,
        image_url: card.querySelector('.ad-image-url').value.trim(),
        link_url: card.querySelector('.ad-link-url').value.trim(),
        html_override: card.querySelector('.ad-html-override').value.trim(),
        is_active: card.querySelector('.ad-active-toggle').checked,
        // Timing, frequency capping and corner position for the interrupting
        // ad types, plus the paid-member opt-out for every type. Kept in one
        // jsonb column so adding a knob later needs no schema migration.
        config: {
            delay_seconds: Math.max(0, parseInt(card.querySelector('.ad-delay').value, 10) || 0),
            auto_close_seconds: Math.max(0, parseInt(card.querySelector('.ad-autoclose').value, 10) || 0),
            frequency: card.querySelector('.ad-frequency').value,
            position: card.querySelector('.ad-position').value,
            hide_for_paid: card.querySelector('.ad-hide-paid').checked
        },
        updated_at: new Date().toISOString()
    };

    if (displayType === 'popup_collage') {
        try {
            payload.collage_images = await adUploadCollageTilesIfNeeded(id, slotKey, card);
        } catch (e) {
            showToast(e.message, true);
            return;
        }
    }

    const { error } = await sb.from('ad_slots').update(payload).eq('id', id);
    if (error) { showToast('Failed to save ad: ' + error.message, true); return; }
    adPendingImageFiles.delete(id);
    showToast('Ad slot saved. Live on site now.');
    logAction('ad_slot_save', id, { is_active: payload.is_active });
}

async function deleteAdSlot(id, card) {
    if (!confirm('Delete this ad slot permanently?')) return;
    const { error } = await sb.from('ad_slots').delete().eq('id', id);
    if (error) { showToast('Failed to delete: ' + error.message, true); return; }
    card.remove();
    showToast('Ad slot deleted.');
}

// Mirrors prediction_arena.js's COLLAGE_TILE_OFFSETS exactly, so the
// preview's entrance/exit animation matches the live site. If you change
// one, change the other.
const ADMIN_COLLAGE_TILE_OFFSETS = {
    top_left:     { tx: -70, ty: -50 },
    left_small:   { tx: -90, ty: 0 },
    left_tall:    { tx: -70, ty: 50 },
    top_mid_a:    { tx: -25, ty: -70 },
    top_mid_b:    { tx: 0,   ty: -70 },
    top_mid_c:    { tx: 25,  ty: -70 },
    top_right:    { tx: 70,  ty: -50 },
    right_wide:   { tx: 90,  ty: 0 },
    bottom_right: { tx: 70,  ty: 50 },
    bottom_bar:   { tx: 0,   ty: 70 },
};

function buildAdminCollagePreviewBox(images, linkUrl, onFullyClosed) {
    const box = document.createElement('div');
    box.className = 'sapex-ad-popup-box pa2-collage-box';
    const grid = document.createElement('div');
    grid.className = 'pa2-collage-grid';
    const tileEls = [];

    const mainTile = document.createElement('div');
    mainTile.className = 'pa2-collage-tile main';
    const link = document.createElement('a');
    link.href = linkUrl || '#'; link.target = '_blank'; link.rel = 'noopener sponsored';
    const mainImg = document.createElement('img');
    mainImg.src = images.main;
    link.appendChild(mainImg);
    mainTile.appendChild(link);
    const closeBtn = document.createElement('button');
    closeBtn.className = 'pa2-collage-close';
    closeBtn.setAttribute('aria-label', 'Close preview');
    closeBtn.innerHTML = '<i class="fa-solid fa-xmark"></i>';
    closeBtn.onclick = (e) => { e.preventDefault(); e.stopPropagation(); box._playExit(); };
    mainTile.appendChild(closeBtn);
    grid.appendChild(mainTile);
    tileEls.push(mainTile);

    Object.keys(ADMIN_COLLAGE_TILE_OFFSETS).forEach(key => {
        if (!images[key]) return;
        const tile = document.createElement('div');
        tile.className = `pa2-collage-tile ${key}`;
        const { tx, ty } = ADMIN_COLLAGE_TILE_OFFSETS[key];
        tile.style.setProperty('--tx', `${tx}px`);
        tile.style.setProperty('--ty', `${ty}px`);
        const img = document.createElement('img');
        img.src = images[key];
        tile.appendChild(img);
        grid.appendChild(tile);
        tileEls.push(tile);
    });
    box.appendChild(grid);

    requestAnimationFrame(() => {
        tileEls.forEach((el, i) => {
            el.style.animationDelay = `${i * 0.05}s`;
            el.classList.add('pa2-anim-in');
        });
    });

    box._playExit = () => {
        tileEls.forEach((el, i) => {
            el.style.animationDelay = `${i * 0.03}s`;
            el.classList.remove('pa2-anim-in');
            el.classList.add('pa2-anim-out');
        });
        setTimeout(onFullyClosed, 480);
    };

    return box;
}

// Previews the CURRENT form state — including unsaved edits and
// not-yet-uploaded files — exactly as it will render live, without
// requiring Active to be on or anything to be saved first.
function previewAdSlot(card) {
    const id = card.dataset.adId;
    const displayType = card.querySelector('.ad-display-type').value;
    const linkUrl = card.querySelector('.ad-link-url').value.trim();
    const htmlOverride = card.querySelector('.ad-html-override').value.trim();
    const pendingMain = adPendingImageFiles.get(id);
    const imageUrl = pendingMain ? URL.createObjectURL(pendingMain) : card.querySelector('.ad-image-url').value.trim();

    const overlay = document.createElement('div');
    overlay.className = 'sapex-ad-popup-overlay';

    const label = document.createElement('div');
    label.style.cssText = 'position:fixed;top:16px;left:50%;transform:translateX(-50%);background:rgba(0,0,0,0.75);color:#fff;padding:6px 16px;border-radius:20px;font-size:0.78rem;z-index:5001;white-space:nowrap;';
    const TYPE_LABELS = { banner: 'Banner', popup: 'Popup', popup_collage: 'Popup Collage', corner_toast: 'Corner Message' };
    label.textContent = `Preview only — ${TYPE_LABELS[displayType] || 'Banner'} — nothing is live or saved`;

    let box = null;
    const close = () => { if (box && box._playExit) box._playExit(); else overlay.remove(); };

    if (displayType === 'popup_collage') {
        const images = {};
        AD_COLLAGE_TILES.forEach(tile => {
            const pendingFile = adPendingCollageFiles.get(`${id}:${tile.key}`);
            if (pendingFile) { images[tile.key] = URL.createObjectURL(pendingFile); return; }
            const tileEl = card.querySelector(`.ad-collage-tile[data-tile="${tile.key}"]`);
            const url = tileEl ? tileEl.querySelector('.ad-collage-url').value.trim() : '';
            if (url) images[tile.key] = url;
        });
        if (!images.main) { showToast('Add a Main Pose image first to preview the collage.', true); return; }
        box = buildAdminCollagePreviewBox(images, linkUrl, () => overlay.remove());
    } else if (displayType === 'corner_toast') {
        // Shown at its true 340px render width so the creative can be judged
        // at the size a reader actually sees, rather than blown up to popup
        // width. The corner it slides into is whatever the Behaviour panel
        // says; that part is not simulated here.
        if (!htmlOverride && !imageUrl) { showToast('Add an image (or Custom HTML) first to preview this corner message.', true); return; }
        box = document.createElement('div');
        box.className = 'sapex-ad-popup-box';
        box.style.maxWidth = '340px';
        const closeBtn = document.createElement('button');
        closeBtn.className = 'sapex-ad-popup-close';
        closeBtn.setAttribute('aria-label', 'Close preview');
        closeBtn.innerHTML = '<i class="fa-solid fa-xmark"></i>';
        closeBtn.onclick = close;
        box.appendChild(closeBtn);
        if (htmlOverride) {
            const wrap = document.createElement('div');
            wrap.innerHTML = htmlOverride;
            box.appendChild(wrap);
        } else {
            const link = document.createElement('a');
            link.href = linkUrl || '#'; link.target = '_blank'; link.rel = 'noopener sponsored';
            const img = document.createElement('img');
            img.src = imageUrl;
            img.style.cssText = 'width:100%;display:block;';
            link.appendChild(img);
            box.appendChild(link);
        }
    } else if (displayType === 'popup') {
        box = document.createElement('div');
        box.className = 'sapex-ad-popup-box';
        const closeBtn = document.createElement('button');
        closeBtn.className = 'sapex-ad-popup-close';
        closeBtn.setAttribute('aria-label', 'Close preview');
        closeBtn.innerHTML = '<i class="fa-solid fa-xmark"></i>';
        closeBtn.onclick = close;
        box.appendChild(closeBtn);
        if (htmlOverride) {
            const wrap = document.createElement('div');
            wrap.innerHTML = htmlOverride;
            box.appendChild(wrap);
        } else if (imageUrl) {
            const link = document.createElement('a');
            link.href = linkUrl || '#'; link.target = '_blank'; link.rel = 'noopener sponsored';
            const img = document.createElement('img');
            img.src = imageUrl;
            img.style.cssText = 'width:100%;display:block;';
            link.appendChild(img);
            box.appendChild(link);
        } else {
            showToast('Add an image (or Custom HTML) first to preview this popup.', true);
            return;
        }
    } else {
        // Banner — shown inline within a labeled frame, since a banner
        // normally sits inside the page's own layout, not a standalone box.
        if (!htmlOverride && !imageUrl) { showToast('Add an image (or Custom HTML) first to preview this banner.', true); return; }
        box = document.createElement('div');
        box.className = 'sapex-ad-popup-box';
        box.style.maxWidth = '640px';
        const closeBtn = document.createElement('button');
        closeBtn.className = 'sapex-ad-popup-close';
        closeBtn.setAttribute('aria-label', 'Close preview');
        closeBtn.innerHTML = '<i class="fa-solid fa-xmark"></i>';
        closeBtn.onclick = close;
        box.appendChild(closeBtn);
        const inner = document.createElement('div');
        inner.style.cssText = 'padding:20px;';
        const note = document.createElement('p');
        note.style.cssText = 'color:var(--text-muted);font-size:0.78rem;margin:0 0 12px;';
        note.textContent = 'Renders inline wherever this slot sits on the page — shown here at a representative width, not full page context.';
        inner.appendChild(note);
        if (htmlOverride) {
            const wrap = document.createElement('div');
            wrap.innerHTML = htmlOverride;
            inner.appendChild(wrap);
        } else {
            const link = document.createElement('a');
            link.href = linkUrl || '#'; link.target = '_blank'; link.rel = 'noopener sponsored';
            link.className = 'sapex-ad-slot-link';
            const img = document.createElement('img');
            img.src = imageUrl;
            img.className = 'sapex-ad-slot-img';
            link.appendChild(img);
            inner.appendChild(link);
        }
        box.appendChild(inner);
    }

    overlay.appendChild(label);
    overlay.appendChild(box);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
    document.addEventListener('keydown', function escHandler(e) {
        if (e.key === 'Escape') { close(); document.removeEventListener('keydown', escHandler); }
    });
    document.body.appendChild(overlay);
}

// Picks from the placements the site can actually render (AD_KNOWN_SLOTS),
// with a custom-key escape hatch at the bottom. Slots that already exist are
// disabled in the list — one row per placement, so creating a duplicate key
// would just hide one of them behind the other.
async function createNewAdSlot() {
    const { data: existing } = await sb.from('ad_slots').select('slot_key');
    const taken = new Set((existing || []).map(r => r.slot_key));

    const overlay = document.createElement('div');
    overlay.className = 'sapex-ad-popup-overlay';
    const box = document.createElement('div');
    box.className = 'sapex-ad-popup-box';
    box.style.cssText = 'max-width:520px;padding:24px;background:var(--bg-card);';
    box.innerHTML = `
        <h3 style="margin:0 0 6px;font-size:1rem;">New ad slot</h3>
        <p class="tab-hint" style="margin:0 0 14px;">Pick a placement. The site already has a spot waiting for each of these — it appears as soon as you upload a creative and switch the slot Active.</p>
        <select id="new-slot-picker" class="input-field" style="width:100%;">
            ${AD_KNOWN_SLOTS.map(g => `
                <optgroup label="${escapeHtml(g.group)}">
                    ${g.items.map(i => `<option value="${i.key}" data-type="${i.type}" ${taken.has(i.key) ? 'disabled' : ''}>${escapeHtml(i.name)}${taken.has(i.key) ? ' — already exists' : ''}</option>`).join('')}
                </optgroup>`).join('')}
            <optgroup label="Other">
                <option value="__custom__">Custom slot key…</option>
            </optgroup>
        </select>
        <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:18px;">
            <button id="new-slot-cancel" class="btn-primary-small" style="background:transparent;border:1px solid var(--border-color);">Cancel</button>
            <button id="new-slot-create" class="btn-primary-small">Create slot</button>
        </div>`;
    overlay.appendChild(box);
    overlay.addEventListener('click', e => { if (e.target === overlay) overlay.remove(); });
    document.body.appendChild(overlay);
    box.querySelector('#new-slot-cancel').onclick = () => overlay.remove();

    box.querySelector('#new-slot-create').onclick = async () => {
        const sel = box.querySelector('#new-slot-picker');
        const chosen = sel.value;
        let key, name, type;

        if (chosen === '__custom__') {
            const typed = prompt('Custom slot key (must match the key the site code looks for):');
            if (!typed) return;
            key = typed.trim().toLowerCase().replace(/\s+/g, '_');
            name = key;
            type = 'banner';
        } else {
            const opt = sel.options[sel.selectedIndex];
            if (opt.disabled) { showToast('That slot already exists — edit it below instead.', true); return; }
            key = chosen;
            name = opt.textContent.trim();
            type = opt.dataset.type || 'banner';
        }

        const defaults = (type === 'corner_toast')
            ? { delay_seconds: 15, auto_close_seconds: 20, frequency: 'session', position: 'bottom-right', hide_for_paid: false }
            : (type === 'popup')
                ? { delay_seconds: 8, auto_close_seconds: 0, frequency: 'session', position: 'bottom-right', hide_for_paid: false }
                : { delay_seconds: 0, auto_close_seconds: 0, frequency: 'always', position: 'bottom-right', hide_for_paid: false };

        const { error } = await sb.from('ad_slots').insert({
            slot_key: key, name, display_type: type, is_active: false, display_order: 99, config: defaults
        });
        if (error) { showToast('Failed to create slot: ' + error.message, true); return; }
        overlay.remove();
        showToast('Slot created. Add a creative, then switch it Active.');
        loadAdsTab();
    };
}

// ============================================================
// BLOG TAB — manual posts + full list (manual & bot) with edit/delete
// ============================================================
let blogEditingId = null; // null = creating a new post; otherwise the id being edited
let blogPendingImageFile = null;
let blogEditingBodyless = false; // true when the post being edited has no article text in the database (text lives in the published page)

function blogResetForm() {
    blogEditingId = null;
    blogEditingBodyless = false;
    blogPendingImageFile = null;
    document.getElementById('blog-form-id').value = '';
    document.getElementById('blog-form-title').value = '';
    document.getElementById('blog-form-category').value = 'signals';
    document.getElementById('blog-form-dek').value = '';
    document.getElementById('blog-form-body').value = '';
    document.getElementById('blog-form-image').value = '';
    document.getElementById('blog-form-image-alt').value = '';
    document.getElementById('blog-form-image-preview').style.display = 'none';
    document.getElementById('blog-form-heading').textContent = 'Blog: Add a Post';
    document.getElementById('blog-post-btn').innerHTML = '<i class="fa-solid fa-paper-plane"></i> Publish Post';
    document.getElementById('blog-cancel-edit-btn').style.display = 'none';
    document.getElementById('blog-form-status').textContent = '';
}

function blogSlugify(text) {
    return (text || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 80) || 'post';
}

// Shrinks the cover image in the browser BEFORE it is uploaded (max 1400px wide,
// WebP). The bot later moves it from Supabase Storage into the site itself.
async function blogCompressImage(file, maxW = 1400, quality = 0.82) {
    try {
        if (!file.type || !file.type.startsWith('image/') || file.type === 'image/gif' || file.type === 'image/svg+xml') return file;
        const bmp = await createImageBitmap(file);
        const scale = Math.min(1, maxW / bmp.width);
        const w = Math.round(bmp.width * scale), h = Math.round(bmp.height * scale);
        const canvas = document.createElement('canvas');
        canvas.width = w; canvas.height = h;
        canvas.getContext('2d').drawImage(bmp, 0, 0, w, h);
        const blob = await new Promise(res => canvas.toBlob(res, 'image/webp', quality));
        if (!blob || blob.size >= file.size) return file;
        return new File([blob], file.name.replace(/\.[^.]+$/, '') + '.webp', { type: 'image/webp' });
    } catch (e) { return file; }
}

async function blogUploadImageIfNeeded() {
    if (!blogPendingImageFile) return undefined; // undefined = leave image_url untouched on edit
    const file = await blogCompressImage(blogPendingImageFile);
    const path = `${Date.now()}-${blogSlugify(file.name.replace(/\.[^.]+$/, ''))}.${file.name.split('.').pop()}`;
    const { error: uploadError } = await sb.storage.from('blog-images').upload(path, file, { upsert: false, cacheControl: '31536000' });
    if (uploadError) throw new Error('Image upload failed: ' + uploadError.message);
    const { data } = sb.storage.from('blog-images').getPublicUrl(path);
    return data.publicUrl;
}

document.getElementById('blog-form-image').addEventListener('change', (e) => {
    const file = e.target.files[0];
    blogPendingImageFile = file || null;
    const preview = document.getElementById('blog-form-image-preview');
    if (file) {
        preview.querySelector('img').src = URL.createObjectURL(file);
        preview.style.display = 'block';
    } else {
        preview.style.display = 'none';
    }
});

async function publishOrUpdateBlogPost() {
    const title = document.getElementById('blog-form-title').value.trim();
    const category = document.getElementById('blog-form-category').value;
    const dek = document.getElementById('blog-form-dek').value.trim();
    const body = document.getElementById('blog-form-body').value.trim();
    const imageAlt = document.getElementById('blog-form-image-alt').value.trim();
    const statusEl = document.getElementById('blog-form-status');

    if (!title || !dek || (!body && !blogEditingBodyless)) {
        statusEl.textContent = 'Fill in title, description, and article body.';
        statusEl.style.color = '#ef4444';
        return;
    }
    if (blogPendingImageFile && !imageAlt) {
        statusEl.textContent = 'Add alt text for the image (required for SEO/accessibility).';
        statusEl.style.color = '#ef4444';
        return;
    }

    statusEl.textContent = blogEditingId ? 'Saving...' : 'Publishing...';
    statusEl.style.color = 'var(--text-muted)';

    let imageUrl;
    try {
        imageUrl = await blogUploadImageIfNeeded();
    } catch (e) {
        statusEl.textContent = e.message;
        statusEl.style.color = '#ef4444';
        showToast(e.message, true);
        return;
    }

    const payload = { title, category, dek, image_alt: imageAlt || null };
    if (body) {   // empty body on a bodyless post = leave the published text untouched
        payload.body = body;
        payload.read_time_minutes = Math.max(2, Math.round(body.split(/\s+/).length / 200));
    }
    if (imageUrl !== undefined) payload.image_url = imageUrl;

    let error;
    if (blogEditingId) {
        ({ error } = await sb.from('blog_posts').update(payload).eq('id', blogEditingId));
    } else {
        payload.slug = `${blogSlugify(title)}-${Date.now().toString(36)}`;
        payload.source = 'manual';
        payload.status = 'published';
        ({ error } = await sb.from('blog_posts').insert(payload));
    }

    if (error) {
        statusEl.textContent = 'Failed: ' + error.message;
        statusEl.style.color = '#ef4444';
        showToast('Failed to save post: ' + error.message, true);
        return;
    }

    showToast(blogEditingId ? 'Post updated. Live on site within a few minutes.' : 'Post published. Live on site within a few minutes.');
    logAction(blogEditingId ? 'blog_post_updated' : 'blog_post_created', title, { category });
    blogResetForm();
    refreshBlogPostsList();
}

document.getElementById('blog-post-btn').addEventListener('click', publishOrUpdateBlogPost);
document.getElementById('blog-cancel-edit-btn').addEventListener('click', blogResetForm);

function editBlogPost(post) {
    blogEditingId = post.id;
    blogPendingImageFile = null;
    document.getElementById('blog-form-id').value = post.id;
    document.getElementById('blog-form-title').value = post.title || '';
    document.getElementById('blog-form-category').value = post.category || 'signals';
    document.getElementById('blog-form-dek').value = post.dek || '';
    document.getElementById('blog-form-body').value = post.body || '';
    blogEditingBodyless = !post.body;
    document.getElementById('blog-form-image-alt').value = post.image_alt || '';
    const preview = document.getElementById('blog-form-image-preview');
    if (post.image_url) {
        preview.querySelector('img').src = post.image_url;
        preview.style.display = 'block';
    } else {
        preview.style.display = 'none';
    }
    document.getElementById('blog-form-heading').textContent = 'Blog: Editing Post';
    document.getElementById('blog-post-btn').innerHTML = '<i class="fa-solid fa-check"></i> Save Changes';
    document.getElementById('blog-cancel-edit-btn').style.display = 'inline-flex';
    document.getElementById('blog-form-status').textContent = blogEditingBodyless
        ? 'The article text is kept in the published page, not the database. Leave the body empty to keep it as it is (title, description, category and image can still be changed).'
        : '';
    document.getElementById('tab-blog').scrollIntoView({ behavior: 'smooth' });
}

async function deleteBlogPost(id, row) {
    if (!confirm('Delete this post? This removes it from the live site on the next sync (within a few minutes) and cannot be undone.')) return;
    const { error } = await sb.from('blog_posts').delete().eq('id', id);
    if (error) { showToast('Failed to delete: ' + error.message, true); return; }
    if (row) row.remove();
    showToast('Post deleted.');
    logAction('blog_post_deleted', String(id));
    if (blogEditingId === id) blogResetForm();
}

const BLOG_CATEGORY_LABELS = {
    signals: 'Signals', georisk: 'Geo Risk', updates: 'Product Updates', market: 'Market Notes',
    covert: 'Secret Intel', prediction: 'Prediction Arena', digital_assets: 'Digital Assets',
};

async function refreshBlogPostsList() {
    const tbody = document.getElementById('blog-posts-table-body');
    const { data, error } = await sb.from('blog_posts').select('*').order('published_at', { ascending: false });

    if (error) { tbody.innerHTML = `<tr><td colspan="6" class="table-empty">${escapeHtml(error.message)}</td></tr>`; return; }
    if (!data || !data.length) { tbody.innerHTML = `<tr><td colspan="6" class="table-empty">No posts yet.</td></tr>`; return; }

    tbody.innerHTML = data.map(p => `
        <tr data-post-id="${p.id}">
            <td style="max-width:320px;">${escapeHtml(p.title)}</td>
            <td>${escapeHtml(BLOG_CATEGORY_LABELS[p.category] || p.category)}</td>
            <td>${p.source === 'manual' ? 'Manual' : 'Bot'}</td>
            <td><span class="status-badge ${p.status === 'published' ? 'status-active' : 'status-redeemed'}">${escapeHtml(p.status)}</span></td>
            <td>${p.published_at ? new Date(p.published_at).toLocaleDateString() : 'N/A'}</td>
            <td style="white-space:nowrap;">
                <button class="btn-ghost-small blog-edit-btn" style="width:auto;margin-top:0;display:inline-flex;">Edit</button>
                <button class="btn-danger-small blog-delete-btn" style="margin-left:6px;">Delete</button>
            </td>
        </tr>
    `).join('');

    tbody.querySelectorAll('tr').forEach(row => {
        const id = Number(row.dataset.postId);
        const post = data.find(p => p.id === id);
        row.querySelector('.blog-edit-btn').addEventListener('click', () => editBlogPost(post));
        row.querySelector('.blog-delete-btn').addEventListener('click', () => deleteBlogPost(id, row));
    });
}

// ============================================================
// REELS: Instagram / TikTok / YouTube Shorts links shown as a preview band on the blog page.
// Table `blog_reels` (see reels-setup.sql). The video goes to the private 'reel-uploads' bucket (temporary).
// The bot cuts a 10 s clip + poster into the site repo, deletes the upload and rebuilds blog.html. Nothing is embedded from the platforms.
// ============================================================
let reelPendingFile = null;
let reelsReady = false;

function reelPlatform(url) {
    const u = String(url || '').toLowerCase();
    if (u.includes('instagram.com')) return 'instagram';
    if (u.includes('tiktok.com')) return 'tiktok';
    if (u.includes('youtube.com') || u.includes('youtu.be')) return 'youtube';
    return 'link';
}
const REEL_PLATFORM_LABEL = { instagram: 'Instagram', tiktok: 'TikTok', youtube: 'YouTube', link: 'Link' };

function reelsInit() {
    if (reelsReady) return;
    reelsReady = true;
    document.getElementById('reel-form-image').addEventListener('change', (e) => {
        const file = e.target.files[0];
        reelPendingFile = file || null;
        const box = document.getElementById('reel-form-preview');
        if (!file) { box.style.display = 'none'; return; }
        box.querySelector('video').src = URL.createObjectURL(file);
        box.style.display = 'block';
    });
    document.getElementById('reel-add-btn').addEventListener('click', reelAdd);
}

async function reelAdd() {
    const status = document.getElementById('reel-form-status');
    const btn = document.getElementById('reel-add-btn');
    const url = document.getElementById('reel-form-url').value.trim();
    const title = document.getElementById('reel-form-title').value.trim();
    if (!/^https:\/\//i.test(url)) { status.textContent = 'Paste the full reel link (it starts with https://).'; return; }
    if (!title) { status.textContent = 'Add a short caption.'; return; }
    if (!reelPendingFile) { status.textContent = 'Choose the reel video file.'; return; }
    if (reelPendingFile.size > 50 * 1024 * 1024) { status.textContent = 'That video is over 50 MB. Export a smaller version (for example 720p) and try again.'; return; }
    btn.disabled = true; status.textContent = 'Uploading the video...';
    try {
        const ext = ((reelPendingFile.name.split('.').pop() || 'mp4').toLowerCase().replace(/[^a-z0-9]/g, '')) || 'mp4';
        const path = `${Date.now()}.${ext}`;
        const { error: upErr } = await sb.storage.from('reel-uploads').upload(path, reelPendingFile, { upsert: false, contentType: reelPendingFile.type || 'video/mp4' });
        if (upErr) throw new Error('Video upload failed: ' + upErr.message);
        const { data: top } = await sb.from('blog_reels').select('sort_order').order('sort_order', { ascending: false }).limit(1);
        const nextOrder = ((top && top[0] && top[0].sort_order) || 0) + 1;
        const { error } = await sb.from('blog_reels').insert({ url, title, platform: reelPlatform(url), media_path: path, active: true, sort_order: nextOrder });
        if (error) { await sb.storage.from('reel-uploads').remove([path]); throw new Error(error.message); }
        document.getElementById('reel-form-url').value = '';
        document.getElementById('reel-form-title').value = '';
        document.getElementById('reel-form-image').value = '';
        document.getElementById('reel-form-preview').style.display = 'none';
        reelPendingFile = null;
        status.textContent = '';
        showToast('Reel added. The bot makes the 10-second clip and it is on the blog within about 10 minutes.');
        logAction('blog_reel_added', url);
        refreshReelsList();
    } catch (e) {
        status.textContent = e.message || 'Could not add the reel.';
    } finally {
        btn.disabled = false;
    }
}

async function refreshReelsList() {
    const box = document.getElementById('reel-list');
    const { data, error } = await sb.from('blog_reels').select('*').order('sort_order', { ascending: false }).order('created_at', { ascending: false });
    if (error) { box.innerHTML = `<p class="tab-hint" style="padding:14px;margin:0;">${escapeHtml(error.message)} (run reels-setup.sql in Supabase first)</p>`; return; }
    if (!data || !data.length) { box.innerHTML = '<p class="tab-hint" style="padding:14px;margin:0;">No reels yet. Add the first one above.</p>'; return; }
    box.innerHTML = `<table class="admin-table"><thead><tr><th>Cover</th><th>Caption</th><th>Platform</th><th>Status</th><th>Action</th></tr></thead><tbody>` + data.map(r => `
        <tr data-reel-id="${r.id}">
            <td>${r.thumb_url ? `<img src="${escapeHtml(r.thumb_url)}" alt="" style="width:46px;aspect-ratio:9/16;object-fit:cover;border-radius:8px;display:block;">` : '<span class="tab-hint" style="margin:0;">Processing...</span>'}</td>
            <td style="max-width:320px;"><a href="${escapeHtml(r.url)}" target="_blank" rel="noopener">${escapeHtml(r.title || r.url)}</a></td>
            <td>${escapeHtml(REEL_PLATFORM_LABEL[r.platform] || 'Link')}</td>
            <td><span class="status-badge ${r.active ? 'status-active' : 'status-redeemed'}">${r.active ? 'Shown' : 'Hidden'}</span></td>
            <td style="white-space:nowrap;">
                <button class="btn-ghost-small reel-toggle-btn" style="width:auto;margin-top:0;display:inline-flex;">${r.active ? 'Hide' : 'Show'}</button>
                <button class="btn-danger-small reel-delete-btn" style="margin-left:6px;">Delete</button>
            </td>
        </tr>`).join('') + '</tbody></table>';
    box.querySelectorAll('tr[data-reel-id]').forEach(row => {
        const id = Number(row.dataset.reelId);
        const reel = data.find(r => r.id === id);
        row.querySelector('.reel-toggle-btn').addEventListener('click', async () => {
            const { error: e2 } = await sb.from('blog_reels').update({ active: !reel.active }).eq('id', id);
            if (e2) { showToast('Failed: ' + e2.message, true); return; }
            logAction('blog_reel_toggled', String(id));
            refreshReelsList();
        });
        row.querySelector('.reel-delete-btn').addEventListener('click', async () => {
            if (!confirm('Delete this reel from the blog? This cannot be undone.')) return;
            const { error: e3 } = await sb.from('blog_reels').delete().eq('id', id);
            if (e3) { showToast('Failed to delete: ' + e3.message, true); return; }
            if (reel.media_path) { try { await sb.storage.from('reel-uploads').remove([reel.media_path]); } catch (e) { /* best effort */ } }
            logAction('blog_reel_deleted', String(id));
            showToast('Reel deleted.');
            refreshReelsList();
        });
    });
}

// ============================================================
// ARTICLE TOPICS: subjects the bot writes about before it goes back to its normal story selection.
// Table `article_topics` (see topics-setup.sql). Statuses: pending (waiting) -> used (written) | failed (not written).
// ============================================================
let topicsReady = false;
const TOPIC_DESK_LABEL = { any: 'Any', geo: 'Military & geopolitics', crypto: 'Crypto', gaming: 'Gaming & social' };

function topicsInit() {
    if (topicsReady) return;
    topicsReady = true;
    document.getElementById('topic-add-btn').addEventListener('click', topicAdd);
}

async function topicAdd() {
    const status = document.getElementById('topic-form-status');
    const btn = document.getElementById('topic-add-btn');
    const topic = document.getElementById('topic-form-text').value.trim().replace(/\s+/g, ' ');
    const desk = document.getElementById('topic-form-desk').value;
    const notes = document.getElementById('topic-form-notes').value.trim().replace(/\s+/g, ' ');
    if (topic.length < 5) { status.textContent = 'Write the topic as a short phrase (at least 5 characters).'; return; }
    btn.disabled = true; status.textContent = 'Saving...';
    try {
        const { error } = await sb.from('article_topics').insert({ topic, desk, notes: notes || null, status: 'pending' });
        if (error) throw new Error(error.message);
        document.getElementById('topic-form-text').value = '';
        document.getElementById('topic-form-notes').value = '';
        status.textContent = '';
        showToast('Topic added. The bot writes it in its next article slot.');
        logAction('article_topic_added', topic);
        refreshTopicsList();
    } catch (e) {
        status.textContent = e.message || 'Could not add the topic.';
    } finally {
        btn.disabled = false;
    }
}

async function refreshTopicsList() {
    const box = document.getElementById('topic-list');
    const { data, error } = await sb.from('article_topics').select('*').order('created_at', { ascending: false }).limit(60);
    if (error) { box.innerHTML = `<p class="tab-hint" style="padding:14px;margin:0;">${escapeHtml(error.message)} (run topics-setup.sql in Supabase first)</p>`; return; }
    if (!data || !data.length) { box.innerHTML = '<p class="tab-hint" style="padding:14px;margin:0;">No topics yet. The bot is picking stories as normal.</p>'; return; }
    const badge = (s) => s === 'pending' ? ['status-active', 'Waiting'] : s === 'used' ? ['status-redeemed', 'Written'] : ['status-redeemed', 'Not written'];
    box.innerHTML = `<table class="admin-table"><thead><tr><th>Topic</th><th>Section</th><th>Status</th><th>Added</th><th>Action</th></tr></thead><tbody>` + data.map(t => {
        const [cls, label] = badge(t.status);
        const note = t.status === 'failed' && t.result_note ? `<div class="tab-hint" style="margin:4px 0 0;">${escapeHtml(t.result_note)}</div>` : '';
        const angle = t.notes ? `<div class="tab-hint" style="margin:4px 0 0;">Angle: ${escapeHtml(t.notes)}</div>` : '';
        return `
        <tr data-topic-id="${t.id}">
            <td style="max-width:380px;">${escapeHtml(t.topic)}${angle}${note}</td>
            <td>${escapeHtml(TOPIC_DESK_LABEL[t.desk] || 'Any')}</td>
            <td><span class="status-badge ${cls}">${label}</span></td>
            <td>${t.created_at ? new Date(t.created_at).toLocaleDateString() : ''}</td>
            <td style="white-space:nowrap;">
                ${t.status === 'failed' ? '<button class="btn-ghost-small topic-retry-btn" style="width:auto;margin-top:0;display:inline-flex;">Retry</button>' : ''}
                <button class="btn-danger-small topic-delete-btn" style="margin-left:6px;">Delete</button>
            </td>
        </tr>`;
    }).join('') + '</tbody></table>';
    box.querySelectorAll('tr[data-topic-id]').forEach(row => {
        const id = Number(row.dataset.topicId);
        const retry = row.querySelector('.topic-retry-btn');
        if (retry) retry.addEventListener('click', async () => {
            const { error: e2 } = await sb.from('article_topics').update({ status: 'pending', attempts: 0, result_note: null }).eq('id', id);
            if (e2) { showToast('Failed: ' + e2.message, true); return; }
            logAction('article_topic_retry', String(id));
            refreshTopicsList();
        });
        row.querySelector('.topic-delete-btn').addEventListener('click', async () => {
            if (!confirm('Delete this topic?')) return;
            const { error: e3 } = await sb.from('article_topics').delete().eq('id', id);
            if (e3) { showToast('Failed to delete: ' + e3.message, true); return; }
            logAction('article_topic_deleted', String(id));
            refreshTopicsList();
        });
    });
}

async function loadBlogTab() {
    blogResetForm();
    await refreshBlogPostsList();
    bdLoad();
    reelsInit();
    refreshReelsList();
    topicsInit();
    refreshTopicsList();
}

// ============================================================
// BOT DRAFTS: review queue. A draft is a FILE (<slug>/article.json + an optional cover image) in the
// private 'blog-drafts' Storage bucket; the blog_drafts table holds only a tiny index row (title,
// status, publish time), never article text. Approve stamps publish_at = now + 20 min; the bot
// publishes then and deletes the files.
// ============================================================
const BD_BUCKET = 'blog-drafts';
const BD_DELAY_MINUTES = 20;
let bdRows = [];
let bdCurrent = null;      // { row, doc } for the draft open in the review card
let bdPendingImage = null;
let bdTimer = null;
let bdTick = 0;

function bdSetStatus(msg, isError) {
    const el = document.getElementById('bd-status');
    el.textContent = msg || '';
    el.style.color = isError ? '#ef4444' : 'var(--text-muted)';
}

function bdRenderPreview(body) {
    const html = (body || '').split('\n\n').map(b => b.trim()).filter(Boolean).map(b => {
        if (b.startsWith('## ')) {
            const nl = b.indexOf('\n');
            const head = nl === -1 ? b.slice(3) : b.slice(3, nl);
            const rest = nl === -1 ? '' : b.slice(nl + 1).trim();
            return `<h2>${escapeHtml(head.trim())}</h2>` + (rest ? `<p>${escapeHtml(rest)}</p>` : '');
        }
        return `<p>${escapeHtml(b)}</p>`;
    }).join('');
    document.getElementById('bd-preview').innerHTML = html || '<p>Nothing to preview yet.</p>';
}

function bdCountdownText(iso) {
    const ms = new Date(iso).getTime() - Date.now();
    if (!(ms > 0)) return 'publishing now...';
    const m = Math.floor(ms / 60000), s = Math.floor((ms % 60000) / 1000);
    return `goes live in ${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function bdStartTimer() {
    if (bdTimer) return;
    bdTimer = setInterval(() => {
        document.querySelectorAll('.bd-countdown').forEach(el => { el.textContent = bdCountdownText(el.dataset.at); });
        // while something is counting down (or publishing) re-read the queue every 30 s so a published draft disappears by itself
        const waiting = bdRows.some(r => r.status === 'approved' || r.status === 'publishing');
        if (waiting && !document.hidden && ++bdTick % 30 === 0) bdLoad();
    }, 1000);
}

async function bdLoad() {
    const list = document.getElementById('bd-list');
    const { data, error } = await sb.from('blog_drafts').select('*').order('created_at', { ascending: false });
    if (error) {
        list.innerHTML = `<div class="cm-history-row"><span class="cm-h-main">${escapeHtml(error.message)}</span></div>`;
        return;
    }
    bdRows = data || [];
    document.getElementById('bd-count').textContent = bdRows.length;
    if (!bdRows.length) {
        list.innerHTML = '<div class="cm-history-row"><span class="cm-h-main">No drafts waiting. The bot adds one each article cycle.</span></div>';
        return;
    }
    list.innerHTML = bdRows.map(d => {
        const label = BLOG_CATEGORY_LABELS[d.category] || d.category || '';
        const badge = d.status === 'approved' ? '<span class="status-badge status-active">Approved</span>'
                    : d.status === 'publishing' ? '<span class="status-badge plan-trial">Publishing</span>'
                    : '<span class="status-badge status-redeemed">Draft</span>';
        const when = d.status === 'approved' && d.publish_at
            ? `<span class="bd-countdown" data-at="${escapeHtml(d.publish_at)}">${bdCountdownText(d.publish_at)}</span>` : '';
        const actions = d.status === 'draft'
            ? `<button class="btn-ghost-small bd-open-btn">Review</button><button class="btn-danger-small bd-del-btn">Discard</button>`
            : d.status === 'approved' ? `<button class="btn-ghost-small bd-cancel-btn">Cancel approval</button>` : '';
        const err = d.last_error ? `<div class="bd-err">Last publish attempt failed, retrying: ${escapeHtml(d.last_error)}</div>` : '';
        return `<div class="cm-history-row bd-row" data-slug="${escapeHtml(d.slug)}">
            <span class="cm-h-main">${escapeHtml(d.title)} <span style="color:var(--text-muted);font-size:0.74rem;">· ${escapeHtml(label)}</span></span>
            ${badge}${when}
            <span class="cm-h-meta">${d.created_at ? new Date(d.created_at).toLocaleString() : ''}</span>
            <span class="bd-actions">${actions}</span>${err}
        </div>`;
    }).join('');
    list.querySelectorAll('.bd-row').forEach(row => {
        const slug = row.dataset.slug;
        const on = (sel, fn) => { const b = row.querySelector(sel); if (b) b.addEventListener('click', fn); };
        on('.bd-open-btn', () => bdOpen(slug));
        on('.bd-del-btn', () => bdDiscard(slug));
        on('.bd-cancel-btn', () => bdCancelApproval(slug));
    });
    bdStartTimer();
}

async function bdOpen(slug) {
    const row = bdRows.find(r => r.slug === slug);
    if (!row) return;
    bdSetStatus('Loading draft from storage...');
    document.getElementById('bd-review').style.display = 'block';
    const { data: blob, error } = await sb.storage.from(BD_BUCKET).download(`${slug}/article.json`);
    if (error || !blob) {
        bdSetStatus('Could not read the draft file: ' + (error ? error.message : 'empty'), true);
        return;
    }
    let doc;
    try { doc = JSON.parse(await blob.text()); } catch (e) { bdSetStatus('Draft file is not valid JSON.', true); return; }
    bdCurrent = { row, doc };
    bdPendingImage = null;
    document.getElementById('bd-review-heading').textContent = 'Reviewing: ' + (doc.title || slug);
    document.getElementById('bd-title').value = doc.title || '';
    document.getElementById('bd-category').textContent = BLOG_CATEGORY_LABELS[doc.category] || doc.category || '';
    document.getElementById('bd-dek').value = doc.dek || '';
    document.getElementById('bd-body').value = doc.body || '';
    document.getElementById('bd-alt').value = doc.image_alt || '';
    document.getElementById('bd-image').value = '';
    const img = document.getElementById('bd-image-preview');
    img.style.display = 'none';
    if (row.image_path) {
        const { data: signed } = await sb.storage.from(BD_BUCKET).createSignedUrl(row.image_path, 3600);
        if (signed && signed.signedUrl) { img.src = signed.signedUrl; img.style.display = 'block'; }
    }
    bdRenderPreview(doc.body);
    bdSetStatus('');
    document.getElementById('bd-review').scrollIntoView({ behavior: 'smooth' });
}

function bdClose() {
    bdCurrent = null;
    bdPendingImage = null;
    document.getElementById('bd-review').style.display = 'none';
    bdSetStatus('');
}

async function bdSaveDraft() {
    if (!bdCurrent) return false;
    const slug = bdCurrent.row.slug;
    const title = document.getElementById('bd-title').value.trim();
    const dek = document.getElementById('bd-dek').value.trim();
    const body = document.getElementById('bd-body').value.trim();
    const alt = document.getElementById('bd-alt').value.trim();
    if (!title || !dek || !body) { bdSetStatus('Title, description and body cannot be empty.', true); return false; }
    if ((bdPendingImage || bdCurrent.row.image_path) && !alt) { bdSetStatus('Add alt text for the cover image (SEO/accessibility).', true); return false; }
    bdSetStatus('Saving...');
    try {
        let imagePath = bdCurrent.row.image_path || null;
        if (bdPendingImage) {
            const file = await blogCompressImage(bdPendingImage, 1600, 0.85);
            const ext = (file.name.split('.').pop() || 'webp').toLowerCase().replace(/[^a-z0-9]/g, '') || 'webp';
            const newPath = `${slug}/cover-${Date.now()}.${ext}`;
            const up = await sb.storage.from(BD_BUCKET).upload(newPath, file, { upsert: false, contentType: file.type || undefined });
            if (up.error) throw new Error('Image upload failed: ' + up.error.message);
            if (imagePath) await sb.storage.from(BD_BUCKET).remove([imagePath]);
            imagePath = newPath;
        }
        const doc = Object.assign({}, bdCurrent.doc, {
            title, dek, body, image_alt: alt,
            read_time_minutes: Math.max(2, Math.round(body.split(/\s+/).length / 200)),
        });
        const jsonBlob = new Blob([JSON.stringify(doc)], { type: 'application/json' });
        const up2 = await sb.storage.from(BD_BUCKET).upload(`${slug}/article.json`, jsonBlob, { upsert: true, contentType: 'application/json' });
        if (up2.error) throw new Error('Saving the draft file failed: ' + up2.error.message);
        const { error } = await sb.from('blog_drafts').update({ title, image_path: imagePath }).eq('slug', slug).eq('status', 'draft');
        if (error) throw new Error(error.message);
        bdCurrent.doc = doc;
        bdCurrent.row.image_path = imagePath;
        bdPendingImage = null;
        bdSetStatus('Saved.');
        return true;
    } catch (e) {
        bdSetStatus(e.message, true);
        showToast(e.message, true);
        return false;
    }
}

async function bdApprove() {
    if (!bdCurrent) return;
    const hasImage = bdPendingImage || bdCurrent.row.image_path;
    if (!hasImage && !confirm('No cover image attached. Approve and publish without an image?')) return;
    if (!(await bdSaveDraft())) return;
    const slug = bdCurrent.row.slug;
    const now = new Date();
    const publishAt = new Date(now.getTime() + BD_DELAY_MINUTES * 60000);
    const { data, error } = await sb.from('blog_drafts')
        .update({ status: 'approved', approved_at: now.toISOString(), publish_at: publishAt.toISOString(), last_error: null })
        .eq('slug', slug).eq('status', 'draft').select();
    if (error || !data || !data.length) {
        bdSetStatus('Could not approve: ' + (error ? error.message : 'the draft changed, refresh the list'), true);
        return;
    }
    showToast(`Approved. It goes live in ${BD_DELAY_MINUTES} minutes (you can cancel until then).`);
    logAction('blog_draft_approved', slug, { publish_at: publishAt.toISOString() });
    bdClose();
    bdLoad();
}

async function bdCancelApproval(slug) {
    const { error } = await sb.from('blog_drafts')
        .update({ status: 'draft', approved_at: null, publish_at: null }).eq('slug', slug).eq('status', 'approved');
    if (error) { showToast('Could not cancel: ' + error.message, true); return; }
    showToast('Approval cancelled. The draft is back in the queue.');
    logAction('blog_draft_approval_cancelled', slug);
    bdLoad();
}

async function bdDiscard(slug) {
    if (!confirm('Discard this draft? Its files are deleted and it cannot be recovered.')) return;
    try {
        const { data: files } = await sb.storage.from(BD_BUCKET).list(slug);
        const paths = (files || []).map(f => `${slug}/${f.name}`);
        if (paths.length) await sb.storage.from(BD_BUCKET).remove(paths);
        const { error } = await sb.from('blog_drafts').delete().eq('slug', slug).eq('status', 'draft');
        if (error) throw new Error(error.message);
    } catch (e) { showToast('Could not discard: ' + e.message, true); return; }
    showToast('Draft discarded.');
    logAction('blog_draft_discarded', slug);
    if (bdCurrent && bdCurrent.row.slug === slug) bdClose();
    bdLoad();
}

document.getElementById('bd-refresh-btn').addEventListener('click', bdLoad);
document.getElementById('bd-close-btn').addEventListener('click', bdClose);
document.getElementById('bd-save-btn').addEventListener('click', bdSaveDraft);
document.getElementById('bd-approve-btn').addEventListener('click', bdApprove);
document.getElementById('bd-discard-btn').addEventListener('click', () => { if (bdCurrent) bdDiscard(bdCurrent.row.slug); });
document.getElementById('bd-body').addEventListener('input', (e) => bdRenderPreview(e.target.value));
document.getElementById('bd-image').addEventListener('change', (e) => {
    const file = e.target.files[0];
    bdPendingImage = file || null;
    const img = document.getElementById('bd-image-preview');
    if (file) { img.src = URL.createObjectURL(file); img.style.display = 'block'; }
});


// ============================================================
// ADMIN ACCESS TAB (super_admin only)
// ============================================================
// ============================================================
// RATING COMMENTS TAB (approve / feature / delete)
// Table: rating_comments (see SQL-rating-comments.sql). Admin rights come from the admins table via RLS.
// ============================================================
let commentsFilter = 'pending';

async function updateCommentsBadge() {
    try {
        const { count } = await sb.from('rating_comments').select('user_id', { count: 'exact', head: true }).eq('approved', false);
        const label = document.querySelector('.admin-nav .nav-item[data-tab="comments"] span');
        if (label) label.textContent = count ? `Comments (${count})` : 'Comments';
    } catch (e) { /* non-fatal */ }
}

async function loadCommentsTab() {
    const body = document.getElementById('comments-table-body');
    if (!body) return;
    const sel = document.getElementById('comments-filter');
    if (sel && !sel.dataset.bound) {
        sel.dataset.bound = '1';
        sel.addEventListener('change', () => { commentsFilter = sel.value; loadCommentsTab(); });
        const rf = document.getElementById('comments-refresh');
        if (rf) rf.addEventListener('click', () => loadCommentsTab());
        body.addEventListener('click', onCommentAction);
    }
    body.innerHTML = '<tr><td colspan="6" class="table-empty">Loading...</td></tr>';
    let q = sb.from('rating_comments').select('*').order('created_at', { ascending: false }).limit(200);
    if (commentsFilter === 'pending') q = q.eq('approved', false);
    else if (commentsFilter === 'approved') q = q.eq('approved', true);
    const { data, error } = await q;
    if (error) {
        body.innerHTML = `<tr><td colspan="6" class="table-empty">${escapeHtml(error.message)} (has SQL-rating-comments.sql been run?)</td></tr>`;
        return;
    }
    updateCommentsBadge();
    if (!data || !data.length) {
        body.innerHTML = '<tr><td colspan="6" class="table-empty">Nothing here.</td></tr>';
        return;
    }
    body.innerHTML = data.map(c => {
        const n = Math.max(0, Math.min(5, Number(c.rating) || 0));
        const stars = '★'.repeat(n) + '☆'.repeat(5 - n);
        const status = c.featured ? 'Featured' : (c.approved ? 'Approved' : 'Waiting');
        const id = escapeHtml(c.user_id);
        return `<tr>
            <td style="white-space:nowrap;" title="${n} out of 5">${stars}</td>
            <td style="max-width:380px;white-space:normal;overflow-wrap:anywhere;">${escapeHtml(c.comment || '')}</td>
            <td>${escapeHtml(c.display_name || '(hidden)')}</td>
            <td>${c.created_at ? new Date(c.created_at).toLocaleDateString() : 'N/A'}</td>
            <td><span class="plan-badge ${c.approved ? 'plan-premium' : ''}">${status}</span></td>
            <td style="white-space:nowrap;">
                ${c.approved
                    ? `<button class="btn-danger-small" style="background:transparent;" data-act="unapprove" data-id="${id}">Hide</button>`
                    : `<button class="btn-danger-small" style="background:transparent;" data-act="approve" data-id="${id}">Approve</button>`}
                ${c.featured
                    ? `<button class="btn-danger-small" style="background:transparent;" data-act="unfeature" data-id="${id}">Unfeature</button>`
                    : `<button class="btn-danger-small" style="background:transparent;" data-act="feature" data-id="${id}">Feature</button>`}
                <button class="btn-danger-small" data-act="delete" data-id="${id}">Delete</button>
            </td>
        </tr>`;
    }).join('');
}

async function onCommentAction(e) {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const id = btn.dataset.id, act = btn.dataset.act;
    if (act === 'delete' && !confirm('Delete this comment for good?')) return;
    btn.disabled = true;
    let res;
    if (act === 'delete') {
        res = await sb.from('rating_comments').delete().eq('user_id', id);
    } else {
        const patch = act === 'approve' ? { approved: true }
            : act === 'unapprove' ? { approved: false, featured: false }
            : act === 'feature' ? { approved: true, featured: true }
            : { featured: false };
        res = await sb.from('rating_comments').update(patch).eq('user_id', id);
    }
    if (res.error) { alert('Could not do that: ' + res.error.message); btn.disabled = false; return; }
    logAction('comment_' + act, id);
    loadCommentsTab();
}

async function loadAdminsTab() {
    const { data, error } = await sb.from('admins').select('*').order('added_at', { ascending: true });
    const tbody = document.getElementById('admins-table-body');

    if (error) { tbody.innerHTML = `<tr><td colspan="4" class="table-empty">${error.message}</td></tr>`; return; }

    tbody.innerHTML = (data || []).map(a => `
        <tr>
            <td>${escapeHtml(a.email)}</td>
            <td><span class="plan-badge plan-premium">${a.role.replace('_', ' ')}</span></td>
            <td>${a.added_at ? new Date(a.added_at).toLocaleDateString() : 'N/A'}</td>
            <td>
                ${a.email === currentAdminEmail
                    ? '<span style="color:var(--text-muted);font-size:0.78rem;">(you)</span>'
                    : `<button class="btn-danger-small admin-remove-btn" data-email="${escapeHtml(a.email)}">Remove</button>`}
            </td>
        </tr>
    `).join('');

    tbody.querySelectorAll('.admin-remove-btn').forEach(btn => {
        btn.addEventListener('click', () => removeAdmin(btn.dataset.email));
    });

    document.getElementById('add-admin-btn').addEventListener('click', addAdmin);
}

async function addAdmin() {
    const emailInput = document.getElementById('new-admin-email');
    const roleInput = document.getElementById('new-admin-role');
    const email = emailInput.value.trim().toLowerCase();
    if (!email || !email.includes('@')) { showToast('Enter a valid email.', true); return; }

    const { error } = await sb.from('admins').insert({
        email, role: roleInput.value, added_by: currentAdminEmail
    });
    if (error) { showToast('Failed to add admin: ' + error.message, true); return; }
    showToast(`${email} granted ${roleInput.value} access.`);
    logAction('admin_granted', email, { role: roleInput.value });
    emailInput.value = '';
    loadAdminsTab();
}

async function removeAdmin(email) {
    if (!confirm(`Remove admin access for ${email}?`)) return;
    const { error } = await sb.from('admins').delete().eq('email', email);
    if (error) { showToast('Failed to remove: ' + error.message, true); return; }
    showToast(`${email} removed.`);
    logAction('admin_removed', email);
    loadAdminsTab();
}

// ============================================================
// BOOT
// ============================================================
document.addEventListener('DOMContentLoaded', bootAdmin);

// ============================================================
// 🎯 BOUNTY PROFILES (Conflict Map tab)
// The bot (bounty_bot.py on the VPS) researches names, verifies >= 2 sources and drops profiles into the
// review queue (status 'pending'). Approve/Reject here; the bot publishes approved ones to /bounties.json.
// Tables are admin-only (RLS), the public map never touches Supabase for this.
// ============================================================
let _btyInit = false;

// Attribute-safe escaping (the shared escapeHtml() leaves quotes alone, which is not safe inside value="...").
function btyEsc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function initBountyAdmin() {
    if (!_btyInit) {
        _btyInit = true;
        document.getElementById('bty-refresh-btn').onclick = loadBountyAdmin;
        document.getElementById('bty-req-submit').onclick = submitBountyRequest;
        document.getElementById('bty-queue').addEventListener('click', onBountyQueueClick);
        document.getElementById('bty-queue').addEventListener('change', (e) => {
            const cb = e.target.closest('input[data-src]');
            if (!cb) return;
            const card = cb.closest('.cm-card');
            const ok = btyCountOk(card, window._btyRows[card.dataset.id]) >= 2;
            card.querySelector('[data-act="approve"]').disabled = !ok;
            card.querySelector('.bty-need').classList.toggle('show', !ok);
        });
        document.getElementById('bty-queue').addEventListener('change', onBountyPhotoChange);
        document.getElementById('bty-published').addEventListener('click', onBountyPublishedClick);
        document.getElementById('bty-published').addEventListener('change', onBountyPublishedPhotoPick);
    }
    loadBountyAdmin();
}

async function loadBountyAdmin() {
    const [pend, other, reqs] = await Promise.all([
        sb.from('bounty_profiles').select('*').eq('status', 'pending').order('created_at', { ascending: false }).limit(60),
        sb.from('bounty_profiles').select('id,name,country,issuer,issuer_country,reward_amount,reward_currency,case_status,status,updated_at,image_url')
            .in('status', ['approved', 'rejected', 'removed']).order('updated_at', { ascending: false }).limit(100),
        sb.from('bounty_requests').select('*').order('created_at', { ascending: false }).limit(12),
    ]);
    if (pend.error || other.error || reqs.error) {
        const msg = (pend.error || other.error || reqs.error).message;
        document.getElementById('bty-queue').innerHTML = `<div class="tab-hint">Could not load bounty data: ${btyEsc(msg)}. Did you run bounty_schema.sql in the Supabase SQL Editor?</div>`;
        return;
    }
    renderBountyRequests(reqs.data || []);
    window._btyRows = {};
    (pend.data || []).forEach(p => { window._btyRows[p.id] = p; });
    renderBountyQueue(pend.data || []);
    renderBountyPublished(other.data || []);
}

function btyMoney(amount, cur) {
    if (amount == null) return 'not stated';
    try { return new Intl.NumberFormat('en-US', { style: 'currency', currency: cur || 'USD', maximumFractionDigits: 0 }).format(amount); }
    catch (e) { return (cur || '') + ' ' + amount; }
}

async function submitBountyRequest() {
    const name = document.getElementById('bty-req-name').value.trim();
    if (name.length < 3) { showToast('Type the person\'s full name first.', true); return; }
    const row = {
        name,
        country: document.getElementById('bty-req-country').value.trim() || null,
        position: document.getElementById('bty-req-position').value.trim() || null,
        requested_by: currentAdminEmail,
    };
    const { error } = await sb.from('bounty_requests').insert(row);
    if (error) { showToast('Could not submit: ' + error.message, true); return; }
    logAction('bounty_request', name, { country: row.country });
    ['bty-req-name', 'bty-req-country', 'bty-req-position'].forEach(id => { document.getElementById(id).value = ''; });
    showToast('Requested. The bot will research it on its next run (within ~30 min).');
    loadBountyAdmin();
}

function renderBountyRequests(rows) {
    const el = document.getElementById('bty-requests');
    if (!rows.length) { el.innerHTML = ''; return; }
    el.innerHTML = rows.map(r => `
        <div class="bty-req"><div><b>${btyEsc(r.name)}</b>${r.country ? ' · ' + btyEsc(r.country) : ''}${r.position ? ' · ' + btyEsc(r.position) : ''}
        ${r.note ? `<small>${btyEsc(r.note)}</small>` : ''}</div>
        <span class="bty-st ${btyEsc(r.status)}">${btyEsc(r.status.replace('_', ' '))}</span></div>`).join('');
}

function renderBountyQueue(rows) {
    document.getElementById('bty-queue-count').textContent = rows.length;
    const el = document.getElementById('bty-queue');
    if (!rows.length) { el.innerHTML = '<div class="tab-hint">Nothing waiting for review.</div>'; return; }
    el.innerHTML = rows.map(p => {
        const srcs = (p.sources || []);
        const canApprove = btyCountOk(null, p) >= 2;
        const _ps = btyPhotoSrc(p.image_source_url);
        const img = `<img class="bty-q-photo" data-q-photo src="${_ps ? btyEsc(_ps) : BTY_BLANK}" referrerpolicy="no-referrer" alt="" onerror="this.style.visibility='hidden'">`;
        const srcHtml = srcs.map((s, i) => /^https?:\/\//.test(s.url || '') ? `
            <li>${s.verified ? '<span class="ok">✔ auto-verified</span>'
                : `<label class="no"><input type="checkbox" data-src="${i}" ${s.admin_confirmed ? 'checked' : ''}> I opened it and it names this person</label>${s.blocked ? ' <small>(this site blocks bots)</small>' : ''}`}
            <br><a href="${btyEsc(s.url)}" target="_blank" rel="noopener noreferrer">${btyEsc(s.title || s.domain)}</a>
            <small>(${btyEsc(s.domain || '')}${s.official ? ', official' : ''})</small></li>` : '').join('');
        const f = (k, v) => btyEsc(v == null ? '' : v);
        return `
        <div class="cm-card" data-id="${btyEsc(p.id)}">
            <div class="bty-q-head">${img}
                <div class="bty-q-meta">
                    <span class="bty-conf ${btyEsc(p.confidence || 'low')}">${btyEsc(p.confidence || 'low')} confidence</span>
                    <span class="bty-conf low" style="background:rgba(148,163,184,.18);color:#94a3b8;">${p.origin === 'manual' ? 'you requested' : 'bot found'}</span><br>
                    Reward: <b>${btyEsc(btyMoney(p.reward_amount, p.reward_currency))}</b> · ${'★'.repeat(p.wanted_level || 1)}<br>
                    Issuer: ${btyEsc([p.issuer, p.issuer_country && '(' + p.issuer_country + ')'].filter(Boolean).join(' ') || '—')}<br>
                    ${p.age ? 'Age ' + btyEsc(p.age) + ' · ' : ''}${btyEsc(p.gender || '')}${p.dob ? ' · born ' + btyEsc(p.dob) : ''}
                </div>
            </div>
            <ul class="bty-srcs">${srcHtml || '<li class="no">No sources found.</li>'}</ul>
            <div class="bty-notes">${btyEsc(p.ai_notes || '')}</div>
            ${p.disputed ? `<div class="bty-dispute-note">⚠ Possibly political/contested: ${btyEsc(p.dispute_note || '')}</div>` : ''}
            <div class="bty-fields">
                <div class="full"><label>Name</label><input class="input-field" data-f="name" value="${f('', p.name)}"></div>
                <div><label>Position / role</label><input class="input-field" data-f="position" value="${f('', p.position)}"></div>
                <div><label>Country (pin)</label><input class="input-field" data-f="country" value="${f('', p.country)}"></div>
                <div><label>Reward amount</label><input class="input-field" data-f="reward_amount" type="number" value="${f('', p.reward_amount)}"></div>
                <div><label>Currency (ISO)</label><input class="input-field" data-f="reward_currency" value="${f('', p.reward_currency || 'USD')}"></div>
                <div><label>Issued by</label><input class="input-field" data-f="issuer" value="${f('', p.issuer)}"></div>
                <div><label>Issuer's country</label><input class="input-field" data-f="issuer_country" value="${f('', p.issuer_country)}"></div>
                <div class="full"><label>Accused of (per issuer)</label><textarea class="input-field" data-f="crimes" rows="3">${f('', p.crimes)}</textarea></div>
                <div><label>Case status</label><select class="input-field" data-f="case_status">
                    ${['wanted', 'captured', 'deceased', 'withdrawn'].map(v => `<option value="${v}" ${p.case_status === v ? 'selected' : ''}>${v}</option>`).join('')}</select></div>
            </div>
            <div class="bty-photo-row">
                <label>Photo (optional) &mdash; upload a picture or paste an image link</label>
                <div class="bty-photo-ctl">
                    <input type="file" accept="image/*" data-photo-file>
                    <input class="input-field" data-photo-url placeholder="https://... image link">
                    <button type="button" class="btn-ghost-small" data-act="photo-clear"><i class="fa-solid fa-trash"></i> No photo</button>
                </div>
                <div class="bty-photo-hint">Saved when you press Approve. Use a picture you are allowed to show (the issuing authority's own poster photo is the safest).</div>
            </div>
            <div class="cm-card-footer">
                <button class="btn-primary-small" data-act="reject" style="background:transparent;border:1px solid var(--border-color);"><i class="fa-solid fa-xmark"></i> Reject</button>
                <button class="btn-primary-small" data-act="approve" ${canApprove ? '' : 'disabled title="Needs 2 verified or confirmed sources on different websites"'}><i class="fa-solid fa-check"></i> Approve</button>
            </div>
            <div class="cm-card-error bty-need ${canApprove ? '' : 'show'}">Approve unlocks when 2 different websites are verified or ticked: open each link, check it names this person and states the reward, then tick its box.</div>
        </div>`;
    }).join('');
}

// Counts distinct websites that are auto-verified OR ticked by the admin on this card (card=null: use saved state).
function btyCountOk(card, p) {
    const set = new Set();
    (p.sources || []).forEach((s, i) => {
        if (!/^https?:\/\//.test(s.url || '')) return;
        const cb = card ? card.querySelector(`input[data-src="${i}"]`) : null;
        if (s.verified || (cb ? cb.checked : s.admin_confirmed)) set.add(s.domain);
    });
    return set.size;
}

function btyConfirmedSources(card, p) {
    return (p.sources || []).map((s, i) => {
        const cb = card.querySelector(`input[data-src="${i}"]`);
        return s.verified ? s : { ...s, admin_confirmed: !!(cb && cb.checked) };
    });
}

function readBountyCard(card) {
    const out = {};
    card.querySelectorAll('[data-f]').forEach(inp => {
        let v = inp.value.trim();
        if (inp.dataset.f === 'reward_amount') v = v === '' ? null : Number(v);
        out[inp.dataset.f] = v === '' ? null : v;
    });
    if (out.reward_currency) out.reward_currency = out.reward_currency.toUpperCase().slice(0, 3);
    return out;
}

async function onBountyQueueClick(e) {
    const btn = e.target.closest('button[data-act]');
    if (!btn || btn.disabled) return;
    const card = btn.closest('.cm-card');
    const id = card.dataset.id;
    if (btn.dataset.act === 'photo-clear') {
        window._btyPhoto[id] = '';
        btySetCardPreview(card, '');
        card.querySelector('[data-photo-file]').value = '';
        card.querySelector('[data-photo-url]').value = '';
        return;
    }
    const fields = readBountyCard(card);
    btn.disabled = true;
    if (btn.dataset.act === 'approve') {
        if (!fields.country) { showToast('Set the country first.', true); btn.disabled = false; return; }
        if (!confirm('Approve "' + fields.name + '"? You confirm you read the sources and the facts match.')) { btn.disabled = false; return; }
        const sourcesNow = btyConfirmedSources(card, window._btyRows[id]);
        const photoUpd = (id in window._btyPhoto) ? { image_source_url: window._btyPhoto[id] || null, image_url: null } : {};
        const { error } = await sb.from('bounty_profiles').update({ ...fields, ...photoUpd, sources: sourcesNow, status: 'approved', reviewed_at: new Date().toISOString(), reviewed_by: currentAdminEmail }).eq('id', id);
        if (error) { showToast(error.message, true); btn.disabled = false; return; }
        logAction('bounty_approve', fields.name, { id });
        showToast('Approved. It will appear on the map within ~30 minutes.');
    } else {
        const { error } = await sb.from('bounty_profiles').update({ status: 'rejected', reviewed_at: new Date().toISOString(), reviewed_by: currentAdminEmail }).eq('id', id);
        if (error) { showToast(error.message, true); btn.disabled = false; return; }
        logAction('bounty_reject', fields.name, { id });
        showToast('Rejected.');
    }
    loadBountyAdmin();
}

function renderBountyPublished(rows) {
    document.getElementById('bty-pub-count').textContent = rows.filter(r => r.status === 'approved').length + ' live';
    const el = document.getElementById('bty-published');
    if (!rows.length) { el.innerHTML = '<div class="tab-hint">No profiles yet.</div>'; return; }
    el.innerHTML = rows.map(r => `
        <div class="cm-history-row bty-pub-row" data-id="${btyEsc(r.id)}" data-name="${btyEsc(r.name)}">
            <div class="cm-h-main">${/^\/bounty\/img\/[A-Za-z0-9._\-]+$/.test(r.image_url || '') ? `<img class="bty-pub-thumb" src="${btyEsc(r.image_url)}" alt="">` : ''}<b>${btyEsc(r.name)}</b> · ${btyEsc(r.country || '—')} · ${btyEsc(btyMoney(r.reward_amount, r.reward_currency))}
              <span class="bty-st ${r.status === 'approved' ? 'done' : 'no_result'}">${btyEsc(r.status)}</span></div>
            <div class="cm-h-meta bty-pubmeta">
              ${r.status === 'approved' ? `
                <label class="btn-primary-small bty-photo-btn" title="Upload a photo for this profile"><i class="fa-solid fa-image"></i> ${r.image_url ? 'Change photo' : 'Add photo'}<input type="file" accept="image/*" data-act="photo-file" hidden></label>
                <button class="btn-primary-small bty-photo-btn" data-act="photo-link" title="Use an image link instead"><i class="fa-solid fa-link"></i> Photo link</button>
                ${r.image_url ? '<button class="btn-primary-small bty-photo-btn" data-act="photo-remove"><i class="fa-solid fa-trash"></i></button>' : ''}
                <select data-act="case" class="input-field" style="padding:3px 6px;font-size:.72rem;">
                  ${['wanted', 'captured', 'deceased', 'withdrawn'].map(v => `<option value="${v}" ${r.case_status === v ? 'selected' : ''}>${v}</option>`).join('')}</select>
                <button class="btn-primary-small" data-act="remove" style="background:transparent;border:1px solid var(--border-color);">Remove from map</button>` : ''}
            </div>
        </div>`).join('');
}

async function onBountyPublishedClick(e) {
    const pb = e.target.closest('button[data-act="photo-link"], button[data-act="photo-remove"]');
    if (pb) {
        const prow = pb.closest('.cm-history-row');
        let val = null;
        if (pb.dataset.act === 'photo-link') {
            const url = (prompt('Paste the image link (https://...) for "' + prow.dataset.name + '":') || '').trim();
            if (!url) return;
            if (!/^https?:\/\//i.test(url)) { showToast('That is not an http(s) link.', true); return; }
            val = 'admin:' + url;
        }
        await btySavePublishedPhoto(prow, val);
        return;
    }
    const btn = e.target.closest('button[data-act="remove"]');
    if (!btn) return;
    const row = btn.closest('.cm-history-row');
    if (!confirm('Remove "' + row.dataset.name + '" from the public map?')) return;
    const { error } = await sb.from('bounty_profiles').update({ status: 'removed' }).eq('id', row.dataset.id);
    if (error) { showToast(error.message, true); return; }
    logAction('bounty_remove', row.dataset.name, { id: row.dataset.id });
    showToast('Removed. The map updates within ~30 minutes.');
    loadBountyAdmin();
}

// ---- bounty photos -------------------------------------------------------------------------------
// The photo is shrunk to 360px wide in the browser and kept as a small data-URL in bounty_profiles.image_source_url
// (no new table column). The bot turns it into /bounty/img/<name>.webp in the site repo within ~30 minutes.
// A pasted link is stored as "admin:<url>" so the bot knows YOU vouched for it (any website allowed).
window._btyPhoto = window._btyPhoto || {};
const BTY_BLANK = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';

function btyPhotoSrc(v) {
    v = String(v || '');
    if (v.startsWith('admin:')) v = v.slice(6);
    return (/^https?:\/\//i.test(v) || /^data:image\//i.test(v)) ? v : '';
}

function btyResizeImage(file) {
    return new Promise((resolve, reject) => {
        if (!file || !/^image\//.test(file.type)) { reject(new Error('Choose an image file (JPG, PNG or WebP).')); return; }
        if (file.size > 10 * 1024 * 1024) { reject(new Error('That image is over 10 MB.')); return; }
        const url = URL.createObjectURL(file);
        const im = new Image();
        im.onload = () => {
            const w = Math.min(360, im.naturalWidth);
            const h = Math.max(1, Math.round(im.naturalHeight * w / im.naturalWidth));
            const c = document.createElement('canvas');
            c.width = w; c.height = h;
            c.getContext('2d').drawImage(im, 0, 0, w, h);
            URL.revokeObjectURL(url);
            let out = c.toDataURL('image/webp', 0.82);
            if (!out.startsWith('data:image/webp')) out = c.toDataURL('image/jpeg', 0.85);
            resolve(out);
        };
        im.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Could not read that image.')); };
        im.src = url;
    });
}

function btySetCardPreview(card, value) {
    const el = card.querySelector('[data-q-photo]');
    if (!el) return;
    const src = btyPhotoSrc(value);
    el.style.visibility = 'visible';
    el.src = src || BTY_BLANK;
}

async function onBountyPhotoChange(e) {
    const card = e.target.closest('.cm-card');
    if (!card) return;
    const id = card.dataset.id;
    if (e.target.matches('[data-photo-file]')) {
        const f = e.target.files && e.target.files[0];
        if (!f) return;
        try {
            const data = await btyResizeImage(f);
            window._btyPhoto[id] = data;
            card.querySelector('[data-photo-url]').value = '';
            btySetCardPreview(card, data);
            showToast('Photo ready. It is saved when you press Approve.');
        } catch (err) { showToast(err.message, true); e.target.value = ''; }
    } else if (e.target.matches('[data-photo-url]')) {
        const url = e.target.value.trim();
        if (!url) return;
        if (!/^https?:\/\//i.test(url)) { showToast('That is not an http(s) link.', true); return; }
        window._btyPhoto[id] = 'admin:' + url;
        card.querySelector('[data-photo-file]').value = '';
        btySetCardPreview(card, url);
        showToast('Photo link set. It is saved when you press Approve.');
    }
}

async function btySavePublishedPhoto(row, value) {
    const { error } = await sb.from('bounty_profiles').update({ image_source_url: value, image_url: null }).eq('id', row.dataset.id);
    if (error) { showToast(error.message, true); return; }
    logAction(value ? 'bounty_photo_set' : 'bounty_photo_remove', row.dataset.name, { id: row.dataset.id });
    showToast(value ? 'Photo saved. It appears on the map within ~30 minutes.' : 'Photo removed. The map updates within ~30 minutes.');
    loadBountyAdmin();
}

async function onBountyPublishedPhotoPick(e) {
    const inp = e.target.closest('input[data-act="photo-file"]');
    if (!inp) return;
    const row = inp.closest('.cm-history-row');
    const f = inp.files && inp.files[0];
    if (!f) return;
    try { await btySavePublishedPhoto(row, await btyResizeImage(f)); }
    catch (err) { showToast(err.message, true); inp.value = ''; }
}

document.addEventListener('change', async (e) => {
    const sel = e.target.closest && e.target.closest('#bty-published select[data-act="case"]');
    if (!sel) return;
    const row = sel.closest('.cm-history-row');
    const { error } = await sb.from('bounty_profiles').update({ case_status: sel.value }).eq('id', row.dataset.id);
    if (error) { showToast(error.message, true); return; }
    logAction('bounty_case_status', row.dataset.name, { id: row.dataset.id, case_status: sel.value });
    showToast('Case status saved. The map updates within ~30 minutes.');
});


// ============================================================
// BOT DATA TAB  (items whose data lives on the VPS, not in Supabase)
// The lists are read from the public JSON snapshots; every button just queues one row in the
// Supabase table `admin_commands`. The VPS data manager applies it within ~10 minutes and the
// site shows the change after the next JSON push (about an hour at most).
// ============================================================
const BOTDATA_TABLES = {
    market_news:            { label: 'Market news',            edit: ['title', 'summary', 'sentiment', 'source'] },
    investment_picks:       { label: 'Investment picks',       edit: ['strategy', 'sentiment', 'holding_period'] },
    geo_predictions:        { label: 'Geo-risk tickets',       edit: ['headline', 'category', 'severity', 'summary'] },
    covert_predictions:     { label: 'Covert intel',           edit: ['title', 'category', 'severity', 'summary'] },
    upcoming_announcements: { label: 'Digital assets',         edit: ['title', 'category', 'ai_analysis_summary', 'estimated_price', 'predicted_platform', 'community_sentiment'] },
    economic_events:        { label: 'Economic calendar',      edit: ['event_name', 'impact', 'ai_prediction', 'sentiment'] },
    market_overview:        { label: 'Market overview',        edit: [] },
    war_country_stats:      { label: 'War map: country stats', edit: ['conflict_name', 'fatalities_note'], pk: 'country_iso3' },
};

function botDataLabel(t, row) {
    return row.title || row.headline || row.event_name || row.asset || row.symbol || row.country_name || ('#' + (row.id ?? row.country_iso3));
}

async function queueBotCommand(table, itemId, action, payload) {
    const { error } = await sb.from('admin_commands').insert({
        target_table: table, item_id: String(itemId), action, payload: payload || null, requested_by: currentAdminEmail || null
    });
    if (error) { showToast('Could not queue command: ' + error.message, true); return false; }
    logAction('botdata_' + action, table + ':' + itemId, payload || {});
    showToast('Queued. The VPS applies it within ~10 minutes; the site updates after the next data push.');
    loadBotDataCommands();
    return true;
}

async function loadBotDataList() {
    const t = document.getElementById('botdata-table').value;
    const cfg = BOTDATA_TABLES[t];
    const box = document.getElementById('botdata-list');
    box.innerHTML = '<p class="table-empty">Loading…</p>';
    let j = null;
    try {
        const r = await fetch('/data/' + t + '.json', { cache: 'no-cache' });
        if (r.ok) j = await r.json();
    } catch (e) {}
    if (!j || !Array.isArray(j.items)) {
        box.innerHTML = '<p class="table-empty">No snapshot published for this table yet (it is probably still stored in Supabase, so nothing to manage here).</p>';
        return;
    }
    const pk = cfg.pk || 'id';
    box.innerHTML = `<p class="tab-hint">Snapshot updated ${btyEsc(j.updated_at || '?')} · ${j.items.length} visible item(s). Hidden items are not listed (use "Unhide by id" below).</p>` +
        j.items.slice(0, 200).map(row => {
            const id = row[pk];
            return `<div class="bd-row" style="display:flex;gap:10px;justify-content:space-between;align-items:center;padding:8px 0;border-bottom:1px solid var(--border-color);font-size:0.82rem;">
                <span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;"><b>${btyEsc(String(id))}</b> · ${btyEsc(botDataLabel(t, row))}</span>
                <span style="display:flex;gap:6px;flex-shrink:0;">
                    ${cfg.edit.length ? `<button class="btn-primary-small bd-edit" data-id="${btyEsc(String(id))}">Edit</button>` : ''}
                    ${t === 'war_country_stats' ? '' : `<button class="btn-primary-small bd-hide" data-id="${btyEsc(String(id))}">Hide</button>
                    <button class="btn-primary-small bd-del" data-id="${btyEsc(String(id))}" style="background:var(--accent-red,#ef4444);">Delete</button>`}
                </span></div>`;
        }).join('');
    box.querySelectorAll('.bd-hide').forEach(b => b.onclick = () => { if (confirm('Hide this item from the site?')) queueBotCommand(t, b.dataset.id, 'hide'); });
    box.querySelectorAll('.bd-del').forEach(b => b.onclick = () => { if (confirm('Permanently delete this item?')) queueBotCommand(t, b.dataset.id, 'delete'); });
    box.querySelectorAll('.bd-edit').forEach(b => b.onclick = () => {
        const field = prompt('Which field? One of: ' + cfg.edit.join(', '));
        if (!field || !cfg.edit.includes(field.trim())) { if (field) showToast('Not an editable field.', true); return; }
        const val = prompt('New value for ' + field.trim() + ':');
        if (val === null) return;
        queueBotCommand(t, b.dataset.id, 'edit', { [field.trim()]: val });
    });
}

async function loadBotDataCommands() {
    const box = document.getElementById('botdata-commands');
    if (!box) return;
    const { data, error } = await sb.from('admin_commands').select('id,target_table,item_id,action,status,result,created_at').order('id', { ascending: false }).limit(15);
    if (error) { box.innerHTML = `<p class="tab-hint">Could not load commands: ${btyEsc(error.message)}. Did you run admin_commands.sql in the Supabase SQL Editor?</p>`; return; }
    box.innerHTML = (data || []).map(c => `<div style="display:flex;gap:10px;justify-content:space-between;padding:6px 0;border-bottom:1px solid var(--border-color);font-size:0.78rem;">
        <span>#${c.id} · ${btyEsc(c.action)} ${btyEsc(c.target_table)} #${btyEsc(c.item_id)}</span>
        <span style="color:var(--text-muted);">${btyEsc(c.status)}${c.result ? ' · ' + btyEsc(c.result) : ''}</span></div>`).join('') || '<p class="table-empty">No commands yet.</p>';
}

function loadBotDataTab() {
    const sel = document.getElementById('botdata-table');
    if (!sel) return;
    sel.innerHTML = Object.entries(BOTDATA_TABLES).map(([k, v]) => `<option value="${k}">${v.label}</option>`).join('');
    sel.onchange = loadBotDataList;
    document.getElementById('botdata-refresh').onclick = () => { loadBotDataList(); loadBotDataCommands(); };
    document.getElementById('botdata-unhide-btn').onclick = () => {
        const id = document.getElementById('botdata-unhide-id').value.trim();
        if (!id) return;
        queueBotCommand(sel.value, id, 'unhide').then(ok => { if (ok) document.getElementById('botdata-unhide-id').value = ''; });
    };
    document.querySelector('.nav-item[data-tab="bot-data"]')?.addEventListener('click', () => { loadBotDataList(); loadBotDataCommands(); });
}