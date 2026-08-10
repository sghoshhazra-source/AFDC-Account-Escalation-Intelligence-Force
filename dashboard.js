const statusSummary = document.getElementById('statusSummary');
const org62StatusSummary = document.getElementById('org62StatusSummary');
const orgcsStatusSummary = document.getElementById('orgcsStatusSummary');
const statusLatency = document.getElementById('statusLatency');
const refreshLabel = document.getElementById('refreshLabel');
const testConnectionButton = document.getElementById('testConnection');
const refreshDataButton = document.getElementById('refreshData');
const themeToggle = document.getElementById('themeToggle');
const globalClaudeApiKeyInput = document.getElementById('globalClaudeApiKey');
const issueClustersButton = document.getElementById('issueClusters');
const issueClusterOutput = document.getElementById('issueClusterOutput');
const clusterTrendChart = document.getElementById('clusterTrendChart');
// References to dashboard control elements.
const tabButtons = document.querySelectorAll('.dashboard-tab');
const topButtons = document.querySelectorAll('.top-button');
const scopeButtons = document.querySelectorAll('.scope-button');
const timeRangeSelect = document.getElementById('timeRangeSelect');
const dashboardTableHeader = document.getElementById('dashboardTableHeader');
const dashboardTableBody = document.getElementById('dashboardTableBody');
const drawerOverlay = document.getElementById('drawerOverlay');
const detailDrawer = document.getElementById('detailDrawer');
const drawerTitle = document.getElementById('drawerTitle');
const drawerContent = document.getElementById('drawerContent');
const drawerClose = document.getElementById('drawerClose');

let lastAuthStatus = {};
let lastQueryRecords = [];
let lastQueryMeta = null;

const NON_JP_FILTER = "Preferred_Shift__c != 'JP' AND support_available_timezone__c != '(GMT+09:00) Japan Standard Time (Asia/Tokyo)'";

function formatLocalTime(timestamp) {
  return new Date(timestamp).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit'
  });
}

function getSelectedTabName() {
  return document.querySelector('.dashboard-tab.active')?.dataset.tab || 'Agentforce';
}

function getSelectedScope() {
  // Return the currently selected scope button value.
  // Used to apply All Accounts / Momentum / Red Accounts filters.
  return document.querySelector('.scope-button.active')?.dataset.scope || 'allAccounts';
}

function getSelectedLimit() {
  // Return the currently selected top-N limit from the top buttons.
  return Number(document.querySelector('.top-button.active')?.dataset.limit) || 10;
}

function getSelectedTimeRange() {
  // Return the currently selected time range for dynamic queries.
  // This value is used in queries such as Sev1 Leaders to switch
  // between LAST_N_DAYS:7, LAST_N_DAYS:30, and LAST_N_DAYS:90.
  return Number(timeRangeSelect?.value || 7);
}

function getActiveProductClause(tabName, orgName) {
  if (tabName === 'Agentforce') {
    return orgName === 'org62'
      ? "Product_Topic__r.Name LIKE '%Agentforce%'"
      : "(Cloud__c LIKE '%Agentforce%' OR Project__c LIKE '%Agentforce%')";
  }

  return orgName === 'org62'
    ? "Product_Topic__r.Name LIKE '%Data Cloud%'"
    : "(Cloud__c LIKE '%Data Cloud%' OR Project__c LIKE '%Data Cloud%')";
}

function chooseAuthorizedOrgName(status) {
  if (status?.activeOrg) return status.activeOrg;
  if (status?.org62Status?.authorized) return 'org62';
  if (status?.orgcsStatus?.authorized) return 'orgcs';
  return null;
}

function getOrgBaseUrl(orgName) {
  if (orgName === 'org62') return 'https://org62.lightning.force.com';
  if (orgName === 'orgcs') return 'https://orgcs.lightning.force.com';
  return null;
}

function getScopeFilter(scope, orgName) {
  if (scope === 'momentum') {
    return "Account.AX_Momentum_Account__c = 'Approved'";
  }
  // Red Accounts is NOT a Case WHERE filter — the `Open_Red_Account__c` field
  // does not exist. Red accounts live on the `Red_Account__x` external object and
  // are resolved via a separate two-step flow (see refreshRedAccounts).
  return '';
}

// Maximum number of Account Ids to feed into the Red_Account__x IN clause,
// to keep the generated SOQL under length/governor limits.
const MAX_RED_ACCOUNT_IDS = 200;

function buildAccountIdsQuery(orgName, tabName) {
  // Step 1 of the Red Accounts flow: collect the AccountIds of cases matching the
  // active product tab and the universal non-JP filter. These Ids are then used to
  // look up red-account status on the Red_Account__x external object.
  const filter = getActiveProductClause(tabName, orgName);
  return `SELECT AccountId
FROM Case
WHERE ${filter}
  AND ${NON_JP_FILTER}`;
}

function buildRedAccountQuery(accountIds, topN) {
  // Step 2 of the Red Accounts flow: look up red-account records on the
  // Red_Account__x external object, keyed by the Account Ids from step 1.
  const idList = accountIds.map((id) => `'${id}'`).join(',');
  return `SELECT Red_Account__c, Name__c, Days_Red__c, Issue__c, DisplayUrl
FROM Red_Account__x
WHERE Red_Account__c IN (${idList})
ORDER BY Days_Red__c DESC
LIMIT ${topN}`;
}

function buildQuery(orgName, scope, topN, timeRange) {
  // Build the SOQL query from current dashboard state.
  // This query is driven by:
  // - the selected product tab (Agentforce / Data Cloud)
  // - the selected account scope (All Accounts / Momentum / Red Accounts)
  // - the selected time window (Last 7/30/90 days)
  // - the current top-N selection
  // The time range is used to support panels such as "Sev1 Leaders (Past N days)"
  // by switching the LAST_N_DAYS clause based on user choice.
  const tabName = getSelectedTabName();
  const filter = getActiveProductClause(tabName, orgName);
  const scopeFilter = getScopeFilter(scope, orgName);

  const baseWhere = `WHERE IsClosed = false
  AND ${filter}
  AND ${NON_JP_FILTER}
  AND CreatedDate = LAST_N_DAYS:${timeRange}` + (scopeFilter ? `\n  AND ${scopeFilter}` : '');

  return `SELECT AccountId, Account.Name, COUNT(Id) openCases
FROM Case
${baseWhere}
GROUP BY AccountId, Account.Name
ORDER BY COUNT(Id) DESC
LIMIT ${topN}`;
}

function updateRefreshTime() {
  refreshLabel.textContent = formatLocalTime(new Date().toISOString());
}

function updatePanelSummary(topN, timeRange) {
  const panelTitle = document.getElementById('panelTitle');
  const panelFilters = document.getElementById('panelFilters');
  if (!panelTitle || !panelFilters) return;

  const scopeLabelMap = {
    allAccounts: 'All Accounts',
    momentum: 'Momentum',
    redAccounts: 'Red Accounts'
  };

  const scopeLabel = scopeLabelMap[getSelectedScope()] || 'All Accounts';
  panelTitle.textContent = 'Top accounts by open cases — Top ' + topN;
  panelFilters.textContent = `Filters: ${getSelectedTabName()} | ${scopeLabel} | Top ${topN} | ${timeRange}d`;
}

// The dashboard refresh logic uses the currently selected time range
// to generate the SOQL time filter in the query builder.
// This enables panels like "Sev1 Leaders (Past N days)" to adapt
// automatically when the user switches between 7/30/90 days.

function loadSavedClaudeKey() {
  chrome.storage.local.get('claudeApiKey', (data) => {
    if (data?.claudeApiKey) {
      globalClaudeApiKeyInput.value = data.claudeApiKey;
      console.log('[dashboard] loaded saved Claude API key');
    }
  });
}

function saveClaudeKey(value) {
  chrome.storage.local.set({ claudeApiKey: value }, () => {
    console.log('[dashboard] saved Claude API key');
  });
}

function formatValue(value) {
  if (value == null) return '';
  if (typeof value === 'object') {
    return JSON.stringify(value);
  }
  return value;
}

function setLoadingState(isLoading) {
  if (isLoading) {
    dashboardTableBody.innerHTML = '<tr><td colspan="5">Refreshing data…</td></tr>';
  }
}

function renderClusterTrendChart(clusterData) {
  clusterTrendChart.innerHTML = '';
  if (!Array.isArray(clusterData) || clusterData.length === 0) {
    clusterTrendChart.textContent = 'No cluster trend data available.';
    return;
  }

  const totalCount = clusterData.reduce((sum, item) => sum + (item.count || 0), 0) || 1;
  clusterData.forEach((item) => {
    const row = document.createElement('div');
    row.className = 'cluster-row';

    const label = document.createElement('div');
    label.className = 'cluster-label';
    label.textContent = item.theme || item.label || 'Unknown theme';

    const barWrapper = document.createElement('div');
    barWrapper.className = 'cluster-bar-wrapper';

    const bar = document.createElement('div');
    bar.className = 'cluster-bar';
    const width = Math.max(6, Math.min(100, Math.round(((item.count || 0) / totalCount) * 100)));
    bar.style.width = `${width}%`;

    const countLabel = document.createElement('div');
    countLabel.className = 'cluster-count';
    countLabel.textContent = `${item.count || 0}`;

    barWrapper.appendChild(bar);
    row.appendChild(label);
    row.appendChild(barWrapper);
    row.appendChild(countLabel);
    clusterTrendChart.appendChild(row);
  });
}

function normalizeClusterResult(result) {
  if (!result) return [];
  if (typeof result === 'string') {
    try {
      return JSON.parse(result);
    } catch (err) {
      return [];
    }
  }
  return Array.isArray(result) ? result : [];
}

function getConnectedOrgLabel(status) {
  if (status?.activeOrg) {
    return `Connected to ${status.activeOrg}`;
  }
  if (status?.org62Authorized) return 'Connected to org62';
  if (status?.orgcsAuthorized) return 'Connected to orgcs';
  return 'Not connected to org62/orgcs';
}

function getOrgStatusIcon(orgStatus) {
  if (!orgStatus) {
    return { icon: '⚠️', label: 'unknown', className: 'unknown' };
  }
  if (orgStatus.authorized && orgStatus.tabOpen) {
    return { icon: '🟢', label: `${orgStatus.org} online`, className: 'online' };
  }
  if (orgStatus.authorized && !orgStatus.tabOpen) {
    return { icon: '🟡', label: `${orgStatus.org} auth only`, className: 'authenticated' };
  }
  return { icon: '🔴', label: `${orgStatus.org} offline`, className: 'offline' };
}

function setOrgStatusDisplay(summaryElement, orgStatus) {
  const statusInfo = getOrgStatusIcon(orgStatus);
  if (!summaryElement) return;

  summaryElement.className = `dashboard-status org-status-pill ${statusInfo.className}`;
  summaryElement.innerHTML = `
    <span class="status-icon">${statusInfo.icon}</span>
    <span class="status-label">${statusInfo.label}</span>
  `;
}

function getStatusIcon(status) {
  if (status?.activeOrg) {
    return { icon: '🔗', label: 'Salesforce connected', className: 'connected' };
  }
  if (status?.org62Status?.authorized || status?.orgcsStatus?.authorized) {
    return { icon: '✅', label: 'Salesforce authorized', className: 'online' };
  }
  return { icon: '⚠️', label: 'No Salesforce session', className: 'offline' };
}

function updateAuthStatusDisplay(status, latencyMs) {
  if (!status) return;
  lastAuthStatus = status;
  const statusInfo = getStatusIcon(status);
  statusSummary.className = `dashboard-status status-pill ${statusInfo.className}`;
  statusSummary.innerHTML = `
    <span class="status-icon">${statusInfo.icon}</span>
    <span class="status-label">${statusInfo.label}</span>
  `;
  setOrgStatusDisplay(org62StatusSummary, status.org62Status);
  setOrgStatusDisplay(orgcsStatusSummary, status.orgcsStatus);
  statusLatency.textContent = `Latency: ${latencyMs != null ? `${latencyMs} ms` : '—'}`;
}

function openDetailsDrawer(title, contentHtml) {
  console.log('[dashboard] openDetailsDrawer', title);
  drawerTitle.textContent = title;
  drawerContent.innerHTML = contentHtml;
  drawerOverlay.classList.add('visible');
  detailDrawer.classList.add('visible');
  detailDrawer.setAttribute('aria-hidden', 'false');

  const reloadButton = drawerContent.querySelector('.drawer-action-reload');
  if (reloadButton) {
    reloadButton.addEventListener('click', (event) => {
      event.preventDefault();
      refreshData();
    });
  }

  const closeButton = drawerContent.querySelector('.drawer-action-close');
  if (closeButton) {
    closeButton.addEventListener('click', (event) => {
      event.preventDefault();
      closeDetailsDrawer();
    });
  }

  const rowElements = drawerContent.querySelectorAll('.drawer-row');
  rowElements.forEach((row) => {
    row.addEventListener('click', () => {
      const index = Number(row.dataset.index);
      const record = lastQueryRecords[index];
      if (!record) return;
      const detailPanel = drawerContent.querySelector('#drawerRecordDetail');
      if (detailPanel) {
        detailPanel.innerHTML = renderRecordDetails(record);
      }
    });
  });
}

function closeDetailsDrawer() {
  drawerOverlay.classList.remove('visible');
  detailDrawer.classList.remove('visible');
  detailDrawer.setAttribute('aria-hidden', 'true');
}

function renderDrawerRecords(title, records, meta) {
  const queryLabel = meta?.queryName ? `${meta.queryName.replace(/([A-Z])/g, ' $1').trim()}` : 'Current query';
  if (!records || !records.length) {
    return `
      <div class="drawer-section">
        <p>No results are available yet. Run a query to populate the dashboard first.</p>
      </div>
    `;
  }

  const fields = Object.keys(records[0]);
  const rows = records.slice(0, 10).map((record, index) => {
    const rowValues = fields.map((field) => `<td>${formatValue(record[field])}</td>`).join('');
    return `<tr class="drawer-row" data-index="${index}">${rowValues}</tr>`;
  }).join('');

  return `
    <div class="drawer-section">
      <p class="drawer-text">Showing details for <strong>${title}</strong>. Use row selection for record drill-down.</p>
      <div class="drawer-action-group">
        <button type="button" class="primary drawer-action-reload">Re-run current query</button>
        <button type="button" class="secondary drawer-action-close">Close</button>
      </div>
    </div>
    <div class="drawer-section">
      <div class="drawer-table-wrap">
        <table class="drawer-table">
          <thead><tr>${fields.map((field) => `<th>${field}</th>`).join('')}</tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    </div>
    <div class="drawer-section drawer-detail-panel" id="drawerRecordDetail">
      <p>Select a row to inspect details here.</p>
    </div>
  `;
}

function renderRecordDetails(record) {
  return `
    <div class="detail-summary">
      ${Object.entries(record).map(([key, value]) => `
        <div class="detail-line"><span class="detail-key">${key}</span><span class="detail-value">${formatValue(value)}</span></div>
      `).join('')}
    </div>
  `;
}

function renderQueryResult(records) {
  dashboardTableBody.innerHTML = '';

  if (!records || !Array.isArray(records) || records.length === 0) {
    const row = document.createElement('tr');
    row.innerHTML = '<td colspan="5">No results available.</td>';
    dashboardTableBody.appendChild(row);
    return;
  }

  const fields = Object.keys(records[0]);
  dashboardTableHeader.innerHTML = `<tr>${fields.map(field => `<th>${field}</th>`).join('')}</tr>`;

  records.slice(0, 20).forEach((record, index) => {
    const row = document.createElement('tr');
    row.innerHTML = fields.map(field => `<td>${formatValue(record[field])}</td>`).join('');
    row.classList.add('dashboard-row');
    row.dataset.index = index;
    row.addEventListener('click', () => {
      const detailHtml = renderRecordDetails(record);
      openDetailsDrawer(`Row ${index + 1} details`, detailHtml);
    });
    dashboardTableBody.appendChild(row);
  });
}

function getSampleClusterCases() {
  return [
    {
      Id: '5001A00001Example1',
      Subject: 'Authentication failed when connecting to Agentforce API',
      Description: 'Customer cannot sign in, OAuth token refresh errors appear in logs during Agentforce sync.'
    },
    {
      Id: '5001A00001Example2',
      Subject: 'Data Cloud sync lag causes case processing delay',
      Description: 'Large payloads are timing out; case comments are not being ingested into Data Cloud analytics.'
    },
    {
      Id: '5001A00001Example3',
      Subject: 'Agent failures after update release',
      Description: 'Multiple agents are failing with retry loops and internal server errors after the deployment.'
    },
    {
      Id: '5001A00001Example4',
      Subject: 'Latency complaints from active accounts',
      Description: 'Customers report slow dashboard load times and delayed case updates across Data Cloud.'
    },
    {
      Id: '5001A00001Example5',
      Subject: 'Access denied when opening Agentforce cases',
      Description: 'Users receive permission errors for case detail pages and cannot escalate high-priority issues.'
    }
  ];
}

function runIssueClustering() {
  const apiKey = globalClaudeApiKeyInput.value.trim();
  if (!apiKey) {
    issueClusterOutput.textContent = 'Enter Claude API key to run clustering.';
    return;
  }

  issueClustersButton.disabled = true;
  issueClustersButton.textContent = 'Clustering...';
  issueClusterOutput.textContent = 'Sending data to Claude for issue theme clustering...';

  const cases = getSampleClusterCases();
  chrome.runtime.sendMessage({ type: 'clusterIssues', apiKey, cases }, (response) => {
    issueClustersButton.disabled = false;
    issueClustersButton.textContent = 'Run issue clustering';

    if (response?.error) {
      issueClusterOutput.textContent = `Error: ${response.error}`;
      clusterTrendChart.textContent = 'Unable to render cluster trend.';
      return;
    }

    const clusters = normalizeClusterResult(response.result);
    issueClusterOutput.textContent = formatValue(clusters);
    renderClusterTrendChart(clusters);
  });
}

function runQuery(soql) {
  // Promise wrapper around the background runQuery message.
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage({ type: 'runQuery', query: soql }, (response) => {
      if (response?.error) {
        reject(new Error(response.error));
        return;
      }
      resolve(response?.result?.records || []);
    });
  });
}

function finishRefresh(records, meta, startTime) {
  const latencyMs = Math.round(performance.now() - startTime);
  statusLatency.textContent = `Latency: ${latencyMs} ms`;
  lastQueryRecords = records;
  lastQueryMeta = meta;
  renderQueryResult(records);
  updateRefreshTime();
}

function failRefresh(error, startTime) {
  const latencyMs = Math.round(performance.now() - startTime);
  statusLatency.textContent = `Latency: ${latencyMs} ms`;
  dashboardTableBody.innerHTML = `<tr><td colspan="5">Query error: ${error.message}</td></tr>`;
  lastQueryRecords = [];
  lastQueryMeta = null;
}

async function refreshRedAccounts(orgName, tabName, topN, startTime) {
  // Two-step Red Accounts flow:
  //   1. Collect AccountIds of matching cases (product tab + non-JP filter).
  //   2. Look up red-account status on the Red_Account__x external object.
  const accountIdsQuery = buildAccountIdsQuery(orgName, tabName);
  console.log('[dashboard] refreshRedAccounts step 1', { orgName, tabName });

  const caseRecords = await runQuery(accountIdsQuery);
  const accountIds = [...new Set(
    caseRecords.map((record) => record.AccountId).filter(Boolean)
  )].slice(0, MAX_RED_ACCOUNT_IDS);

  if (!accountIds.length) {
    finishRefresh([], { queryName: 'redAccounts', orgName }, startTime);
    return;
  }

  const redAccountQuery = buildRedAccountQuery(accountIds, topN);
  console.log('[dashboard] refreshRedAccounts step 2', { accountIdCount: accountIds.length });
  const redRecords = await runQuery(redAccountQuery);
  finishRefresh(redRecords, { queryName: 'redAccounts', orgName }, startTime);
}

function refreshData() {
  const startTime = performance.now();

  const orgName = chooseAuthorizedOrgName(lastAuthStatus);
  if (!orgName) {
    dashboardTableBody.innerHTML = '<tr><td colspan="5">No authenticated org available. Run connection test first.</td></tr>';
    return;
  }

  const scope = getSelectedScope();
  const tabName = getSelectedTabName();
  const topN = getSelectedLimit();
  const timeRange = getSelectedTimeRange();
  updatePanelSummary(topN, timeRange);
  setLoadingState(true);

  if (scope === 'redAccounts') {
    refreshRedAccounts(orgName, tabName, topN, startTime).catch((error) => {
      console.error('[dashboard] refreshRedAccounts error', error);
      failRefresh(error, startTime);
    });
    return;
  }

  const soql = buildQuery(orgName, scope, topN, timeRange);
  console.log('[dashboard] refreshData', { orgName, scope, topN, timeRange, soqlPreview: soql.slice(0, 120) });

  runQuery(soql)
    .then((records) => finishRefresh(records, { queryName: scope, orgName }, startTime))
    .catch((error) => {
      console.error('[dashboard] refreshData error', error);
      failRefresh(error, startTime);
    });
}

function setupEventHandlers() {
  testConnectionButton.addEventListener('click', () => {
    console.log('[dashboard] testConnection clicked');
    const startTime = performance.now();
    chrome.runtime.sendMessage({ type: 'runConnectionTest' }, (response) => {
      const latencyMs = Math.round(performance.now() - startTime);
      console.log('[dashboard] runConnectionTest response', response, 'latencyMs', latencyMs);
      updateAuthStatusDisplay(response || {}, latencyMs);
      updateRefreshTime();
    });
  });

  refreshDataButton.addEventListener('click', () => {
    console.log('[dashboard] refreshData clicked');
    refreshData();
  });

  globalClaudeApiKeyInput.addEventListener('input', () => {
    const key = globalClaudeApiKeyInput.value.trim();
    saveClaudeKey(key);
  });

  issueClustersButton.addEventListener('click', () => {
    console.log('[dashboard] issueClusters clicked');
    runIssueClustering();
  });

  const detailButtons = document.querySelectorAll('.view-details-button');
  detailButtons.forEach((button) => {
    button.addEventListener('click', () => {
      const detailKey = button.dataset.detail;
      console.log('[dashboard] detail button clicked', detailKey);
      const records = lastQueryRecords.length ? lastQueryRecords : [];
      const contentHtml = records.length
        ? renderDrawerRecords(detailKey, records, lastQueryMeta)
        : `
            <div class="drawer-section">
              <p class="drawer-text">No query results are loaded yet. Run a query first, then retry this drill-down panel.</p>
              <div class="drawer-action-group">
                <button type="button" class="primary drawer-action-reload">Run current query</button>
                <button type="button" class="secondary drawer-action-close">Close</button>
              </div>
            </div>
          `;
      openDetailsDrawer(detailKey, contentHtml);
    });
  });

  themeToggle.addEventListener('click', () => {
    document.body.classList.toggle('dark-mode');
    updateThemeToggleLabel();
  });

  drawerClose.addEventListener('click', () => {
    console.log('[dashboard] drawerClose clicked');
    closeDetailsDrawer();
  });

  drawerOverlay.addEventListener('click', () => {
    closeDetailsDrawer();
  });

  tabButtons.forEach((button) => {
    button.addEventListener('click', () => {
      console.log('[dashboard] tab clicked', button.dataset.tab);
      tabButtons.forEach((btn) => btn.classList.remove('active'));
      button.classList.add('active');
      refreshData();
    });
  });

  scopeButtons.forEach((button) => {
    button.addEventListener('click', () => {
      console.log('[dashboard] scope clicked', button.dataset.scope);
      scopeButtons.forEach((btn) => btn.classList.remove('active'));
      button.classList.add('active');
      refreshData();
    });
  });

  timeRangeSelect?.addEventListener('change', () => {
    console.log('[dashboard] time range changed', timeRangeSelect.value);
    refreshData();
  });

  topButtons.forEach((button) => {
    button.addEventListener('click', () => {
      console.log('[dashboard] top button clicked', button.dataset.limit);
      topButtons.forEach((btn) => btn.classList.remove('active'));
      button.classList.add('active');
      refreshData();
    });
  });
}

function updateThemeToggleLabel() {
  const isDark = document.body.classList.contains('dark-mode');
  themeToggle.textContent = isDark ? '☀️ Light mode' : '🌙 Dark mode';
}

window.addEventListener('DOMContentLoaded', () => {
  console.log('[dashboard] DOMContentLoaded');
  setupEventHandlers();
  loadSavedClaudeKey();
  updateThemeToggleLabel();
  chrome.runtime.sendMessage({ type: 'getAuthStatus' }, (response) => {
    console.log('[dashboard] getAuthStatus response', response);
    if (response) {
      updateAuthStatusDisplay(response);
    }
  });
  updateRefreshTime();
});
