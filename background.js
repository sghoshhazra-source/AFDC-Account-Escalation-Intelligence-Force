const ORG62_URLS = ['https://org62.lightning.force.com', 'https://org62.my.salesforce.com'];
const ORGCS_URLS = ['https://orgcs.lightning.force.com', 'https://orgcs.my.salesforce.com'];
const HEARTBEAT_ALARM = 'auth-heartbeat';
const clusterCache = new Map();

function getCookie(url, name) {
  return new Promise((resolve) => {
    chrome.cookies.get({ url, name }, (cookie) => {
      resolve(cookie?.value ?? null);
    });
  });
}

async function getCookieFromUrls(urls, name) {
  for (const url of urls) {
    const value = await getCookie(url, name);
    if (value) {
      return { value, url };
    }
  }
  return { value: null, url: null };
}

async function autoDetectSid() {
  try {
    const org62Result = await getCookieFromUrls(ORG62_URLS, 'sid');
    if (org62Result.value) {
      return { sid: org62Result.value, org: 'org62', instanceUrl: org62Result.url || ORG62_URLS[0] };
    }

    const orgcsResult = await getCookieFromUrls(ORGCS_URLS, 'sid');
    if (orgcsResult.value) {
      return { sid: orgcsResult.value, org: 'orgcs', instanceUrl: orgcsResult.url || ORGCS_URLS[0] };
    }

    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const tab = tabs[0];
    if (!tab?.url?.includes('salesforce.com') && !tab?.url?.includes('force.com')) {
      return { sid: null, org: null, instanceUrl: null, error: 'Active tab is not a Salesforce page. Open Org62 or OrgCS first.' };
    }

    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => {
        try { if (window.UserContext?.sessionId) return window.UserContext.sessionId; } catch (_) {}
        const match = document.cookie.match(/sid=([^;]+)/);
        return match ? match[1] : null;
      }
    });

    const fallbackSid = results?.[0]?.result || null;
    if (fallbackSid) {
      const org = tab.url.includes('orgcs') ? 'orgcs' : tab.url.includes('org62') ? 'org62' : null;
      const instanceUrl = org === 'orgcs' ? ORGCS_URLS[0] : ORG62_URLS[0];
      return { sid: fallbackSid, org, instanceUrl };
    }

    return {
      sid: null,
      org: null,
      instanceUrl: null,
      error: 'SID cookie not accessible. Open Salesforce tab or log in and retry.'
    };
  } catch (err) {
    console.error('[CSA-BG] autoDetectSid error:', err);
    return { sid: null, org: null, instanceUrl: null, error: err.message };
  }
}

async function getSFCookie() {
  const { value } = await getCookieFromUrls(ORG62_URLS, 'sid');
  if (!value) {
    throw new Error('Not authenticated. Please log in to org62. Open org62 and log in first.');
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

async function findSalesforceTab(orgType) {
  const urlPatterns = orgType === 'orgcs'
    ? ['*://orgcs.lightning.force.com/*', '*://orgcs.my.salesforce.com/*']
    : ['*://org62.lightning.force.com/*', '*://org62.my.salesforce.com/*'];

  const tabs = await chrome.tabs.query({ url: urlPatterns });
  return tabs[0] || null;
}

async function querySOQL(sid, instanceUrl, soql) {
  const encoded = encodeURIComponent(soql);
  const url = `${instanceUrl}/services/data/v59.0/query?q=${encoded}`;
  console.log('[CSA-BG] querySOQL', { url, sidPreview: sid?.slice(0, 8) + '...' });

  const res = await fetch(url, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${sid}`,
      'Content-Type': 'application/json'
    }
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(`SOQL query failed (${res.status}): ${text}`);
  }
  return JSON.parse(text);
}

async function runQueryInSalesforceTab(query, instanceUrl, orgType) {
  const tab = await findSalesforceTab(orgType);
  if (!tab) {
    throw new Error(`No open Salesforce tab found for ${orgType || 'org62/orgcs'}. Open the org and retry.`);
  }

  console.log('[CSA-BG] runQueryInSalesforceTab', { tabId: tab.id, instanceUrl, orgType });

  const results = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: async (queryText, url) => {
      const response = await fetch(`${url}/services/data/v59.0/query/?q=${encodeURIComponent(queryText)}`, {
        method: 'GET',
        credentials: 'include'
      });
      const text = await response.text();
      if (!response.ok) {
        throw new Error(`Query failed: ${response.status} ${response.statusText} ${text}`);
      }
      return JSON.parse(text);
    },
    args: [query, instanceUrl]
  });

  return results?.[0]?.result ?? null;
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
  const detection = await autoDetectSid();
  const org62Cookie = await getCookieFromUrls(ORG62_URLS, 'sid');
  const orgcsCookie = await getCookieFromUrls(ORGCS_URLS, 'sid');

  const org62TabOpen = await isTabOpen(['*://org62.lightning.force.com/*', '*://org62.my.salesforce.com/*']);
  const orgcsTabOpen = await isTabOpen(['*://orgcs.lightning.force.com/*', '*://orgcs.my.salesforce.com/*']);

  const org62Authorized = org62Cookie.value ? await fetchAuthCheck(ORG62_URLS[0]) : false;
  const orgcsAuthorized = orgcsCookie.value ? await fetchAuthCheck(ORGCS_URLS[0]) : false;

  const activeOrg = detection.org || (org62Authorized ? 'org62' : orgcsAuthorized ? 'orgcs' : null);

  return {
    sid: detection.sid,
    detectedOrg: detection.org,
    instanceUrl: detection.instanceUrl,
    org62CookieExists: Boolean(org62Cookie.value),
    orgcsCookieExists: Boolean(orgcsCookie.value),
    org62TabOpen,
    orgcsTabOpen,
    org62Authorized,
    orgcsAuthorized,
    activeOrg,
    lastChecked: new Date().toISOString(),
    error: detection.error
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

chrome.action.onClicked.addListener(() => {
  chrome.tabs.create({ url: chrome.runtime.getURL('dashboard.html') });
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === 'getAuthStatus') {
    chrome.storage.local.get('authStatus', (data) => {
      sendResponse(data.authStatus ?? {
        org62CookieExists: false,
        orgcsCookieExists: false,
        org62TabOpen: false,
        orgcsTabOpen: false,
        org62Authorized: false,
        orgcsAuthorized: false,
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

  if (message?.type === 'runQuery') {
    (async () => {
      const { baseUrl, query } = message;
      console.log('[CSA-BG] runQuery request', { baseUrl, query });
      if (!query) {
        sendResponse({ error: 'query is required.' });
        return;
      }

      const detection = await autoDetectSid();
      console.log('[CSA-BG] autoDetectSid', detection);
      const effectiveBaseUrl = baseUrl || detection.instanceUrl;

      if (!effectiveBaseUrl || !detection.sid) {
        sendResponse({ error: detection.error || 'Could not detect a valid Salesforce session. Run connection test and ensure org62/orgcs is open.' });
        return;
      }

      try {
        const json = await querySOQL(detection.sid, effectiveBaseUrl, query);
        sendResponse({ result: json, detectedOrg: detection.org, detectedInstanceUrl: effectiveBaseUrl });
      } catch (error) {
        console.error('[CSA-BG] runQuery error', error);
        sendResponse({ error: error.message });
      }
    })();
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
