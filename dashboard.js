const statusSummary = document.getElementById('statusSummary');
const statusLatency = document.getElementById('statusLatency');
const refreshLabel = document.getElementById('refreshLabel');
const testConnectionButton = document.getElementById('testConnection');
const refreshDataButton = document.getElementById('refreshData');
const goOnlineButton = document.getElementById('goOnline');
const goOfflineButton = document.getElementById('goOffline');
const themeToggle = document.getElementById('themeToggle');
const claudeApiKeyInput = document.getElementById('claudeApiKey');
const issueClustersButton = document.getElementById('issueClusters');
const issueClusterOutput = document.getElementById('issueClusterOutput');
const tabButtons = document.querySelectorAll('.dashboard-tab');
const topButtons = document.querySelectorAll('.top-button');
const queryButtons = document.querySelectorAll('.query-button');
const dashboardTableHeader = document.getElementById('dashboardTableHeader');
const dashboardTableBody = document.getElementById('dashboardTableBody');

let offlineMode = false;
let lastAuthStatus = {};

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

function getSelectedQueryName() {
  return document.querySelector('.query-button.active')?.dataset.query || 'topOpenCases';
}

function getSelectedLimit() {
  return Number(document.querySelector('.top-button.active')?.dataset.limit) || 10;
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
  if (status?.org62Authorized) return 'org62';
  if (status?.orgcsAuthorized) return 'orgcs';
  return null;
}

function getOrgBaseUrl(orgName) {
  if (orgName === 'org62') return 'https://org62.lightning.force.com';
  if (orgName === 'orgcs') return 'https://orgcs.lightning.force.com';
  return null;
}

function buildQuery(queryName, orgName) {
  const limit = getSelectedLimit();
  const tabName = getSelectedTabName();
  const filter = getActiveProductClause(tabName, orgName);
  const baseWhere = `WHERE IsClosed = false
  AND ${filter}
  AND ${NON_JP_FILTER}`;

  switch (queryName) {
    case 'highPriorityAccounts':
      return `SELECT AccountId, Account.Name, COUNT(Id) highPriorityCount
FROM Case
${baseWhere}
  AND Severity_Level__c IN('Level 1 - Critical','Level 2 - Urgent')
GROUP BY AccountId, Account.Name
ORDER BY COUNT(Id) DESC
LIMIT ${limit}`;
    case 'topEscalations':
      return `SELECT AccountId, Account.Name, COUNT(Id) escalatedCount
FROM Case
${baseWhere}
  AND IsEscalated = true
GROUP BY AccountId, Account.Name
ORDER BY COUNT(Id) DESC
LIMIT ${limit}`;
    case 'topOpenCases':
    default:
      return `SELECT AccountId, Account.Name, COUNT(Id) openCases
FROM Case
${baseWhere}
GROUP BY AccountId, Account.Name
ORDER BY COUNT(Id) DESC
LIMIT ${limit}`;
  }
}

function updateRefreshTime() {
  refreshLabel.textContent = formatLocalTime(new Date().toISOString());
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

function updateAuthStatusDisplay(status, latencyMs) {
  if (!status) return;
  lastAuthStatus = status;
  statusSummary.textContent = `org62 logged in: ${status.org62CookieExists ? 'yes' : 'no'} · org62 tab open: ${status.org62TabOpen ? 'yes' : 'no'} · org62 authorized: ${status.org62Authorized ? 'yes' : 'no'} · orgCS tab open: ${status.orgcsTabOpen ? 'yes' : 'no'} · orgCS authorized: ${status.orgcsAuthorized ? 'yes' : 'no'}`;
  statusLatency.textContent = `Latency: ${latencyMs \!= null ? `${latencyMs} ms` : '—'}`;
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

  records.slice(0, 20).forEach(record => {
    const row = document.createElement('tr');
    row.innerHTML = fields.map(field => `<td>${formatValue(record[field])}</td>`).join('');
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
  const apiKey = claudeApiKeyInput.value.trim();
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
      return;
    }

    issueClusterOutput.textContent = formatValue(response.result);
  });
}

function refreshData() {
  const startTime = performance.now();

  if (offlineMode) {
    dashboardTableBody.innerHTML = '<tr><td colspan="5">Offline mode active. Enable online mode to refresh.</td></tr>';
    return;
  }

  const orgName = chooseAuthorizedOrgName(lastAuthStatus);
  const baseUrl = getOrgBaseUrl(orgName);
  if (!orgName || !baseUrl) {
    dashboardTableBody.innerHTML = '<tr><td colspan="5">No authenticated org available. Run connection test first.</td></tr>';
    return;
  }

  const queryName = getSelectedQueryName();
  const soql = buildQuery(queryName, orgName);
  setLoadingState(true);

  chrome.runtime.sendMessage({ type: 'runQuery', baseUrl, query: soql }, (response) => {
    const latencyMs = Math.round(performance.now() - startTime);
    statusLatency.textContent = `Latency: ${latencyMs} ms`;

    if (response?.error) {
      dashboardTableBody.innerHTML = `<tr><td colspan="5">Query error: ${response.error}</td></tr>`;
      return;
    }

    renderQueryResult(response.result?.records || []);
    updateRefreshTime();
  });
}

function setupEventHandlers() {
  testConnectionButton.addEventListener('click', () => {
    const startTime = performance.now();
    chrome.runtime.sendMessage({ type: 'runConnectionTest' }, (response) => {
      const latencyMs = Math.round(performance.now() - startTime);
      updateAuthStatusDisplay(response || {}, latencyMs);
      updateRefreshTime();
    });
  });

  refreshDataButton.addEventListener('click', refreshData);

  goOnlineButton.addEventListener('click', () => {
    offlineMode = false;
    goOnlineButton.disabled = true;
    goOfflineButton.disabled = false;
    dashboardTableBody.innerHTML = '<tr><td colspan="5">Online mode enabled. Refreshing data...</td></tr>';
    refreshData();
  });

  goOfflineButton.addEventListener('click', () => {
    offlineMode = true;
    goOfflineButton.disabled = true;
    goOnlineButton.disabled = false;
    dashboardTableBody.innerHTML = '<tr><td colspan="5">Offline mode enabled. No network requests will run.</td></tr>';
  });

  issueClustersButton.addEventListener('click', runIssueClustering);

  themeToggle.addEventListener('click', () => {
    document.body.classList.toggle('dark-mode');
  });

  tabButtons.forEach((button) => {
    button.addEventListener('click', () => {
      tabButtons.forEach((btn) => btn.classList.remove('active'));
      button.classList.add('active');
      updateRefreshTime();
    });
  });

  queryButtons.forEach((button) => {
    button.addEventListener('click', () => {
      queryButtons.forEach((btn) => btn.classList.remove('active'));
      button.classList.add('active');
      refreshData();
    });
  });

  topButtons.forEach((button) => {
    button.addEventListener('click', () => {
      topButtons.forEach((btn) => btn.classList.remove('active'));
      button.classList.add('active');
      refreshData();
    });
  });
}

window.addEventListener('DOMContentLoaded', () => {
  setupEventHandlers();
  chrome.runtime.sendMessage({ type: 'getAuthStatus' }, (response) => {
    if (response) {
      updateAuthStatusDisplay(response);
    }
  });
  updateRefreshTime();
});
