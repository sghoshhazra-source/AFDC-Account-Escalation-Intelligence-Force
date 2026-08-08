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

function buildCloudClause() {
  return [
    "Cloud__c LIKE '%Agentforce%'",
    "Cloud__c LIKE '%Data Cloud%'",
    "Project__c LIKE '%Agentforce%'",
    "Project__c LIKE '%Data Cloud%'"
  ].join(' OR ');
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
  const queueDays = Number(queueDaysInput.value) || 3;
  const cloudClause = buildCloudClause();
  const severityFilter = buildSeverityFilter();

  switch (template) {
    case 'highPriorityAccounts':
      return `SELECT AccountId, Account.Name, COUNT(Id) OpenCaseCount\nFROM Case\nWHERE IsClosed = false\nAND (${cloudClause})\nAND ${severityFilter}\nGROUP BY AccountId, Account.Name\nORDER BY COUNT(Id) DESC\nLIMIT ${limit}`;
    case 'longOpenCases':
      return `SELECT Id, CaseNumber, Subject, Status, Priority, OwnerId, CreatedDate, LastModifiedDate, Cloud__c, Project__c\nFROM Case\nWHERE IsClosed = false\nAND (${cloudClause})\nAND Age_days__c > ${ageDays}\nORDER BY CreatedDate ASC`;
    case 'staleCases':
      return `SELECT Id, CaseNumber, Subject, Status, Priority, OwnerId, CreatedDate\nFROM Case\nWHERE IsClosed = false\nAND Id NOT IN (\n  SELECT ParentId\n  FROM EmailMessage\n  WHERE MessageDate >= LAST_N_DAYS:${staleDays}\n)\nAND Id NOT IN (\n  SELECT ParentId\n  FROM CaseComment\n  WHERE CreatedDate >= LAST_N_DAYS:${staleDays}\n)\nAND (${cloudClause})\nAND ${severityFilter}\nORDER BY CreatedDate ASC\nLIMIT ${limit}`;
    case 'escalatedCases':
      return `SELECT Id, CaseNumber, Subject, Status, Priority, IsEscalated, Management_Escalation_Status__c, Escalation_Reason__c, Severity_Level__c, CreatedDate, LastModifiedDate\nFROM Case\nWHERE IsClosed = false\nAND IsEscalated = true\nORDER BY LastModifiedDate DESC`;
    case 'topEscalations':
      return `SELECT AccountId, COUNT(Id) EscalationCount\nFROM Case\nWHERE IsEscalated = TRUE\nAND AccountId != NULL\nAND (${cloudClause})\nGROUP BY AccountId\nORDER BY COUNT(Id) DESC\nLIMIT ${escalationLimit}`;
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
  lines.push(`GUS logged in: ${status.gusCookieExists ? 'yes' : 'no'}`);
  lines.push(`SF tab open: ${status.sfTabOpen ? 'yes' : 'no'}`);
  lines.push(`GUS tab open: ${status.gusTabOpen ? 'yes' : 'no'}`);
  lines.push(`SF authorized: ${status.sfAuthorized ? 'yes' : 'no'}`);
  lines.push(`GUS authorized: ${status.gusAuthorized ? 'yes' : 'no'}`);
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

function setupEventHandlers() {
  testConnectionButton.addEventListener('click', runConnectionTest);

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
