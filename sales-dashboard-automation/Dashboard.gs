/**
 * Sales Dashboard — embedded in the Sheet via custom menu.
 * Authentication is handled by Sheet access (no URLs, no tokens).
 *
 * Open the Sheet → "📊 Sales Dashboard" menu → "Open Dashboard".
 */

// ═════════════════════════════════════════════════════════════════════
// MENU
// ═════════════════════════════════════════════════════════════════════

function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('📊 Sales Dashboard')
    .addItem('Open Dashboard', 'showDashboard')
    .addSeparator()
    .addItem('Run EOD Summary Now', 'sendEODUpdate')
    .addItem('Test Slack Alert', 'testHotAlert')
    .addToUi();
}

function showDashboard() {
  const html = HtmlService.createHtmlOutputFromFile('Dashboard')
    .setTitle('Sales Dashboard')
    .setWidth(1200)
    .setHeight(800);
  SpreadsheetApp.getUi().showModalDialog(html, 'Sales Dashboard');
}

// ═════════════════════════════════════════════════════════════════════
// DATA AGGREGATION — called from Dashboard.html via google.script.run
// ═════════════════════════════════════════════════════════════════════

/**
 * Returns everything the dashboard needs in one call.
 * Structure:
 *   today:       KPI block matching the Slack EOD format
 *   trend14:     last 14 days of Daily_Activity (for line charts)
 *   funnel:      MTD funnel across all leads
 *   leaderboard: BDR meeting count this week
 *   recentPositive: last 10 positive replies
 *   lastUpdated: ISO timestamp of the most recent event
 */
function getDashboardData() {
  const tz = CONFIG.TIMEZONE;
  const today = Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd');

  const dailyRows = _readTab(TABS.DAILY);
  const callsRows = _readTab(TABS.CALLS);
  const meetingsRows = _readTab(TABS.MEETINGS);
  const repliesRows = _readTab(TABS.REPLIES);
  const eventsRows = _readTab(TABS.EVENTS);

  return {
    today: _buildTodayKPIs(today, dailyRows, callsRows, meetingsRows),
    trend14: _buildTrend(dailyRows, 14, tz),
    mtd: _buildMTD(dailyRows, tz),
    funnel: _buildFunnel(dailyRows, tz),
    leaderboard: _buildLeaderboard(meetingsRows, tz),
    recentPositive: _buildRecentPositive(repliesRows, 10),
    eventsToday: _countEventsToday(eventsRows, today, tz),
    lastUpdated: eventsRows.length > 1
      ? Utilities.formatDate(new Date(eventsRows[eventsRows.length - 1][0]), tz, 'd MMM HH:mm')
      : '—',
    generatedAt: Utilities.formatDate(new Date(), tz, 'd MMM yyyy HH:mm'),
  };
}

function _readTab(name) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(name);
  if (!sheet) return [];
  return sheet.getDataRange().getValues();
}

function _buildTodayKPIs(today, dailyRows, callsRows, meetingsRows) {
  const row = _findDailyRow(dailyRows, today) || _zeroRow(today);
  const col = name => row[DAILY_COLS.indexOf(name)] || 0;

  const emSent = col('Em_Sent');
  const emOpened = col('Em_Opened');
  const emReplies = col('Em_Replies');
  const emPositive = col('Em_Positive');
  const emBounced = col('Em_Bounced');

  const calls = _sumRowsForDate(callsRows, today, [2, 3]);
  const mtg = _bucketMeetings(meetingsRows, today);

  return {
    li: {
      sent: col('LI_Sent'),
      accepted: col('LI_Accepted'),
      messages: col('LI_Messages'),
      replies: col('LI_Replies'),
      mql: col('LI_MQL'),
    },
    email: {
      sent: emSent,
      opened: emOpened,
      replies: emReplies,
      positive: emPositive,
      bounced: emBounced,
      opps: col('Em_Opps'),
      openRate: emSent ? +(emOpened / emSent * 100).toFixed(2) : 0,
      replyRate: emSent ? +(emReplies / emSent * 100).toFixed(2) : 0,
      positivePct: emReplies ? Math.round(emPositive / emReplies * 100) : 0,
      bounceRate: emSent ? +(emBounced / emSent * 100).toFixed(2) : 0,
    },
    calls: { dials: calls[0], connected: calls[1] },
    meetings: mtg,
  };
}

function _findDailyRow(rows, date) {
  for (let i = 1; i < rows.length; i++) {
    if (_fmtDate(rows[i][0]) === date) return rows[i];
  }
  return null;
}

function _zeroRow(date) {
  const r = new Array(DAILY_COLS.length).fill(0);
  r[0] = date;
  return r;
}

function _fmtDate(cell) {
  if (cell instanceof Date) {
    return Utilities.formatDate(cell, CONFIG.TIMEZONE, 'yyyy-MM-dd');
  }
  return String(cell);
}

function _sumRowsForDate(rows, date, colIdxs) {
  const out = colIdxs.map(() => 0);
  for (let i = 1; i < rows.length; i++) {
    if (_fmtDate(rows[i][0]) !== date) continue;
    colIdxs.forEach((c, j) => { out[j] += Number(rows[i][c]) || 0; });
  }
  return out;
}

function _bucketMeetings(rows, date) {
  const out = { linkedin: 0, email: 0, call: 0, total: 0 };
  for (let i = 1; i < rows.length; i++) {
    if (_fmtDate(rows[i][0]) !== date) continue;
    const ch = String(rows[i][2] || '').toLowerCase();
    if (ch.indexOf('linkedin') >= 0 || ch.indexOf('meta') >= 0) out.linkedin++;
    else if (ch.indexOf('email') >= 0) out.email++;
    else if (ch.indexOf('call') >= 0) out.call++;
    out.total++;
  }
  return out;
}

function _buildTrend(dailyRows, days, tz) {
  const out = [];
  const now = new Date();
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(now.getTime() - i * 86400000);
    const key = Utilities.formatDate(d, tz, 'yyyy-MM-dd');
    const row = _findDailyRow(dailyRows, key) || _zeroRow(key);
    const col = name => Number(row[DAILY_COLS.indexOf(name)]) || 0;
    out.push({
      date: Utilities.formatDate(d, tz, 'd MMM'),
      liSent: col('LI_Sent'),
      liReplies: col('LI_Replies'),
      emSent: col('Em_Sent'),
      emReplies: col('Em_Replies'),
      emPositive: col('Em_Positive'),
      mtg: col('Mtg_LI') + col('Mtg_Email') + col('Mtg_Call'),
    });
  }
  return out;
}

function _buildMTD(dailyRows, tz) {
  const now = new Date();
  const monthStart = Utilities.formatDate(now, tz, 'yyyy-MM-01');
  const today = Utilities.formatDate(now, tz, 'yyyy-MM-dd');
  const totals = {};
  DAILY_COLS.slice(1).forEach(c => { totals[c] = 0; });

  for (let i = 1; i < dailyRows.length; i++) {
    const d = _fmtDate(dailyRows[i][0]);
    if (d < monthStart || d > today) continue;
    DAILY_COLS.slice(1).forEach((c, j) => {
      totals[c] += Number(dailyRows[i][j + 1]) || 0;
    });
  }
  return totals;
}

function _buildFunnel(dailyRows, tz) {
  const mtd = _buildMTD(dailyRows, tz);
  return {
    email: [
      { label: 'Sent', value: mtd.Em_Sent },
      { label: 'Opened', value: mtd.Em_Opened },
      { label: 'Replied', value: mtd.Em_Replies },
      { label: 'Positive', value: mtd.Em_Positive },
      { label: 'Opps', value: mtd.Em_Opps },
    ],
    linkedin: [
      { label: 'Sent', value: mtd.LI_Sent },
      { label: 'Accepted', value: mtd.LI_Accepted },
      { label: 'Messaged', value: mtd.LI_Messages },
      { label: 'Replied', value: mtd.LI_Replies },
      { label: 'MQL', value: mtd.LI_MQL },
    ],
  };
}

function _buildLeaderboard(meetingsRows, tz) {
  const now = new Date();
  const weekStart = new Date(now.getTime() - 7 * 86400000);
  const startKey = Utilities.formatDate(weekStart, tz, 'yyyy-MM-dd');
  const byBdr = {};

  for (let i = 1; i < meetingsRows.length; i++) {
    const d = _fmtDate(meetingsRows[i][0]);
    if (d < startKey) continue;
    const bdr = String(meetingsRows[i][1] || 'Unknown');
    byBdr[bdr] = (byBdr[bdr] || 0) + 1;
  }

  return Object.keys(byBdr)
    .map(k => ({ bdr: k, meetings: byBdr[k] }))
    .sort((a, b) => b.meetings - a.meetings)
    .slice(0, 10);
}

function _buildRecentPositive(repliesRows, limit) {
  const out = [];
  for (let i = repliesRows.length - 1; i > 0 && out.length < limit; i--) {
    if (String(repliesRows[i][4]).toLowerCase() === 'positive') {
      out.push({
        when: Utilities.formatDate(new Date(repliesRows[i][0]), CONFIG.TIMEZONE, 'd MMM HH:mm'),
        source: repliesRows[i][1],
        lead: repliesRows[i][2],
        message: String(repliesRows[i][3] || '').slice(0, 220),
      });
    }
  }
  return out;
}

function _countEventsToday(eventsRows, today, tz) {
  let n = 0;
  for (let i = 1; i < eventsRows.length; i++) {
    const d = _fmtDate(eventsRows[i][0]);
    if (d === today) n++;
  }
  return n;
}
