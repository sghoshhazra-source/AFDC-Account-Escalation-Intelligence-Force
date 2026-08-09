const statusSummary = document.getElementById('statusSummary');
const refreshLabel = document.getElementById('refreshLabel');
const testConnectionButton = document.getElementById('testConnection');
const themeToggle = document.getElementById('themeToggle');
const queryOutput = document.getElementById('queryOutput');
const topLimitSelect = document.getElementById('topLimit');
const severityLevelsSelect = document.getElementById('severityLevels');
const ageDaysInput = document.getElementById('ageDays');
const staleDaysInput = document.getElementById('staleDays');
const escalationLimitInput = document.getElementById('escalationLimit');
const queueDaysInput = document.getElementById('queueDays');
const claudeApiKeyInput = document.getElementById('claudeApiKey');
const issueClustersButton = document.getElementById('issueClusters');
const issueClusterOutput = document.getElementById('issueClusterOutput');
const tabButtons = document.querySelectorAll('.tab');
const managerFilter = document.getElementById('managerFilter');
const openDrilldown = document.getElementById('openDrilldown');

function formatLocalTime(timestamp) {
  return new Date(timestamp).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit'
  });
}

const NON_JP_FILTER = "Preferred_Shift__c != 'JP' AND support_available_timezone__c != '(GMT+09:00) Japan Standard Time (Asia/Tokyo)'";

function getActiveProductClause() {
  const activeTab = document.querySelector('.tab.active')?.dataset.tab || 'Agentforce';
  return activeTab === 'Agentforce'
    ? "Product_Topic__r.Name LIKE '%Agentforce%'"
    : "Product_Topic__r.Name LIKE '%Data Cloud%'";
}

function selectedSeverityLevels() {
  return Array.from(severityLevelsSelect.selectedOptions).map((option) => option.value);
}

function buildSeverityFilter() {
  const values = selectedSeverityLevels();
  if (!values.length) {
    return "Severity_Level__c != NULL";
  }
  const quoted = values.map((value) => `'${value}'`).join(',');
  return `Severity_Level__c IN(${quoted})`;
}

function buildQuery(template) {
  const limit = Number(topLimitSelect.value) || 10;
  const ageDays = Number(ageDaysInput.value) || 10;
  const staleDays = Number(staleDaysInput.value) || 2;
  const escalationLimit = Number(escalationLimitInput.value) || 10;
  const productClause = getActiveProductClause();
  const severityFilter = buildSeverityFilter();

  switch (template) {
    case 'highPriorityAccounts':
      return `SELECT AccountId, Account.Name, COUNT(Id) OpenCaseCount\nFROM Case\nWHERE IsClosed = false\nAND ${productClause}\nAND ${NON_JP_FILTER}\nAND ${severityFilter}\nGROUP BY AccountId, Account.Name\nORDER BY COUNT(Id) DESC\nLIMIT ${limit}`;
    case 'longOpenCases':
      return `SELECT Id, CaseNumber, Subject, Status, Priority, OwnerId, CreatedDate, LastModifiedDate\nFROM Case\nWHERE IsClosed = false\nAND ${productClause}\nAND ${NON_JP_FILTER}\nAND Age_days__c > ${ageDays}\nORDER BY CreatedDate ASC\nLIMIT ${limit}`;
    case 'staleCases':
      return `SELECT Id, CaseNumber, Subject, Status, Priority, OwnerId, CreatedDate\nFROM Case\nWHERE IsClosed = false\nAND Id NOT IN (\n  SELECT ParentId\n  FROM EmailMessage\n  WHERE MessageDate >= LAST_N_DAYS:${staleDays}\n)\nAND Id NOT IN (\n  SELECT ParentId\n  FROM CaseComment\n  WHERE CreatedDate >= LAST_N_DAYS:${staleDays}\n)\nAND ${productClause}\nAND ${NON_JP_FILTER}\nAND ${severityFilter}\nORDER BY CreatedDate ASC\nLIMIT ${limit}`;
    case 'escalatedCases':
      return `SELECT Id, CaseNumber, Subject, Status, Priority, IsEscalated, Management_Escalation_Status__c, Escalation_Reason__c, Severity_Level__c, CreatedDate, LastModifiedDate\nFROM Case\nWHERE IsClosed = false\nAND IsEscalated = true\nAND ${productClause}\nAND ${NON_JP_FILTER}\nORDER BY LastModifiedDate DESC\nLIMIT ${limit}`;
    case 'topEscalations':
      return `SELECT AccountId, COUNT(Id) EscalationCount\nFROM Case\nWHERE IsEscalated = TRUE\nAND AccountId != NULL\nAND ${productClause}\nAND ${NON_JP_FILTER}\nGROUP BY AccountId\nORDER BY COUNT(Id) DESC\nLIMIT ${escalationLimit}`;
    case 'issueClusters':
      return `SELECT Id, CaseNumber, Subject, Description\nFROM Case\nWHERE IsClosed = false\nAND Severity_Level__c = 'Level 1 - Critical'\nAND ${productClause}\nAND ${NON_JP_FILTER}\nORDER BY CreatedDate DESC\nLIMIT 10`;
    default:
      return 'Select a template to preview the query.';
  }
}

function updateQueryDisplay(template) {
  queryOutput.textContent = buildQuery(template);
}

function updateAuthStatusDisplay(status) {
  const lines = [];
  if (status.error) {
    statusSummary.textContent = status.error;
    return;
  }

  const activeTab = document.querySelector('.tab.active')?.dataset.tab || 'Agentforce';
  lines.push(`Active tab: ${activeTab}`);
  lines.push(`SF logged in: ${status.sfCookieExists ? 'yes' : 'no'}`);
  lines.push(`SF tab open: ${status.sfTabOpen ? 'yes' : 'no'}`);
  lines.push(`SF authorized: ${status.sfAuthorized ? 'yes' : 'no'}`);
  statusSummary.textContent = lines.join(' · ');
  refreshLabel.textContent = `Last Refreshed: ${formatLocalTime(status.lastChecked)}`;
}

function requestAuthStatus() {
  chrome.runtime.sendMessage({ type: 'getAuthStatus' }, (response) => {
    updateAuthStatusDisplay(response || {});
  });
}

function runConnectionTest() {
  testConnectionButton.disabled = true;
  testConnectionButton.textContent = 'Testing...';
  chrome.runtime.sendMessage({ type: 'runConnectionTest' }, (response) => {
    updateAuthStatusDisplay(response || {});
    testConnectionButton.disabled = false;
    testConnectionButton.textContent = 'Test connection';
  });
}

function synchronizeFilters() {
  const selectedTab = document.querySelector('.tab.active')?.dataset.tab || 'Agentforce';
  const manager = managerFilter.value.trim() || 'All managers';
  const topLimit = topLimitSelect.value;
  const severity = selectedSeverityLevels().join(', ') || 'Any';

  document.querySelectorAll('.kpi-card span:last-child').forEach((span) => {
    span.textContent = `${selectedTab} insight`; // placeholder update
  });
  const summary = `Filters: ${selectedTab} | ${manager} | Top ${topLimit} | Severity ${severity}`;
  document.title = summary;
}

function formatJsonResult(result) {
  try {
    const parsed = typeof result === 'string' ? JSON.parse(result) : result;
    return JSON.stringify(parsed, null, 2);
  } catch (e) {
    return result;
  }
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

    issueClusterOutput.textContent = formatJsonResult(response.result);
  });
}

function setupEventHandlers() {
  testConnectionButton.addEventListener('click', runConnectionTest);
  issueClustersButton.addEventListener('click', runIssueClustering);

  themeToggle.addEventListener('click', () => {
    document.body.classList.toggle('dark-mode');
  });

  tabButtons.forEach((button) => {
    button.addEventListener('click', () => {
      tabButtons.forEach((btn) => btn.classList.remove('active'));
      button.classList.add('active');
      synchronizeFilters();
      requestAuthStatus();
    });
  });

  document.querySelectorAll('.query-actions button').forEach((button) => {
    button.addEventListener('click', () => {
      updateQueryDisplay(button.dataset.query);
    });
  });

  [topLimitSelect, severityLevelsSelect, ageDaysInput, staleDaysInput, escalationLimitInput, queueDaysInput, managerFilter].forEach((input) => {
    input.addEventListener('input', () => {
      synchronizeFilters();
    });
  });

  openDrilldown.addEventListener('click', () => {
    queryOutput.textContent = 'Drill-down detail view is ready to connect to account-specific data.';
  });
}

window.addEventListener('DOMContentLoaded', () => {
  setupEventHandlers();
  requestAuthStatus();
  synchronizeFilters();
});
