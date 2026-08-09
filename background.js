const SF_BASE_URL = 'https://org62.lightning.force.com';
const HEARTBEAT_ALARM = 'auth-heartbeat';
const clusterCache = new Map();

function getCookie(url, name) {
  return new Promise((resolve) => {
    chrome.cookies.get({ url, name }, (cookie) => {
      resolve(cookie?.value ?? null);
    });
  });
}

async function getSFCookie() {
  const value = await getCookie(SF_BASE_URL, 'sid');
  if (!value) {
    throw new Error('Not authenticated. Please log in to org62.lightning.force.com first.');
  }
  return value;
}

async function fetchAuthCheck(baseUrl) {
  try {
    const response = await fetch(`${baseUrl}/services/data/v57.0/`, {
      method: 'GET',
      credentials: 'include'
    });
    return response.ok;
  } catch (error) {
    return false;
  }
}

function buildClaudePrompt(cases) {
  const caseList = cases.slice(0, 10).map((c, index) => {
    return `${index + 1}. CaseId: ${c.Id || 'unknown'} | Subject: ${c.Subject || ''} | Description: ${c.Description || ''}`;
  }).join('\n');

  return `You are an expert technical support case analyst. Parse the following up to 10 org62 cases and return ONLY valid JSON in this structure: [{"theme":"...","keywords":["..."],"count":n,"exampleCaseId":"...","representativeSubject":"..."}]. Group cases by root issue theme from Subject and Description. Use concise labels and no markdown, no code fences, and no extra text.\n\nCases:\n${caseList}`;
}

async function fetchClaudeClusters(apiKey, cases) {
  const prompt = buildClaudePrompt(cases);
  const cacheKey = `${apiKey}:${btoa(prompt)}`;
  if (clusterCache.has(cacheKey)) {
    return clusterCache.get(cacheKey);
  }

  const response = await fetch('https://eng-ai-model-gateway.sfproxy.devx-preprod.aws-esvc1-useast2.aws.sfdc.cl/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      model: 'claude-sonnet-4-20250514',
      messages: [
        {
          role: 'system',
          content: 'You are an expert technical support case analyst. Return ONLY valid JSON — no markdown, no code fences, no extra text.'
        },
        {
          role: 'user',
          content: prompt
        }
      ]
    })
  });

  const json = await response.json();
  const result = json?.choices?.[0]?.message?.content ?? json?.completion ?? JSON.stringify(json);
  clusterCache.set(cacheKey, result);
  return result;
}

async function isTabOpen(urlPatterns) {
  const tabs = await chrome.tabs.query({ url: urlPatterns });
  return tabs.length > 0;
}

async function testConnection() {
  const sfCookie = await getCookie(SF_BASE_URL, 'sid');
  const sfTabOpen = await isTabOpen(['*://org62.lightning.force.com/*']);
  const sfAuthorized = sfCookie ? await fetchAuthCheck(SF_BASE_URL) : false;

  return {
    sfCookieExists: Boolean(sfCookie),
    sfTabOpen,
    sfAuthorized,
    lastChecked: new Date().toISOString()
  };
}

function persistStatus(status) {
  chrome.storage.local.set({ authStatus: status });
}

async function checkHeartbeat() {
  const status = await testConnection();
  persistStatus(status);
  return status;
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create(HEARTBEAT_ALARM, { periodInMinutes: 1 });
  checkHeartbeat();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === HEARTBEAT_ALARM) {
    checkHeartbeat();
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === 'getAuthStatus') {
    chrome.storage.local.get('authStatus', (data) => {
      sendResponse(data.authStatus ?? {
        sfCookieExists: false,
        gusCookieExists: false,
        sfTabOpen: false,
        gusTabOpen: false,
        sfAuthorized: false,
        gusAuthorized: false,
        lastChecked: null
      });
    });
    return true;
  }

  if (message?.type === 'runConnectionTest') {
    checkHeartbeat()
      .then((status) => sendResponse(status))
      .catch((error) => sendResponse({ error: error.message }));
    return true;
  }

  if (message?.type === 'clusterIssues') {
    const { apiKey, cases } = message;
    if (!apiKey) {
      sendResponse({ error: 'Claude API key is required.' });
      return true;
    }
    if (!Array.isArray(cases) || !cases.length) {
      sendResponse({ error: 'At least one case is required for clustering.' });
      return true;
    }

    fetchClaudeClusters(apiKey, cases)
      .then((result) => sendResponse({ result }))
      .catch((error) => sendResponse({ error: error.message }));
    return true;
  }
});
