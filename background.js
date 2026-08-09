const API_VERSION = '65.0';
const ORG62_URLS = ['https://org62.my.salesforce.com', 'https://org62.lightning.force.com'];
const ORGCS_URLS = ['https://orgcs.my.salesforce.com', 'https://orgcs.lightning.force.com'];
const HEARTBEAT_ALARM = 'auth-heartbeat';
const HEARTBEAT_INTERVAL_MIN = 2;
const clusterCache = new Map();

function normalizeInstanceUrl(url) {
  if (!url) return url;
  return url.replace(/\.lightning\.force\.com$/, '.my.salesforce.com');
}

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
    console.log('[CSA-BG] autoDetectSid start');

    const [org62Result, orgcsResult] = await Promise.all([
      getCookieFromUrls(ORG62_URLS, 'sid'),
      getCookieFromUrls(ORGCS_URLS, 'sid')
    ]);

    console.log('[CSA-BG] org62Result', org62Result);
    console.log('[CSA-BG] orgcsResult', orgcsResult);

    if (org62Result.value && orgcsResult.value) {
      const [org62Valid, orgcsValid] = await Promise.all([
        fetchAuthCheck(normalizeInstanceUrl(org62Result.url || ORG62_URLS[0]), org62Result.value),
        fetchAuthCheck(normalizeInstanceUrl(orgcsResult.url || ORGCS_URLS[0]), orgcsResult.value)
      ]);
      console.log('[CSA-BG] dual cookie auth check', { org62Valid, orgcsValid });
      if (orgcsValid) {
        return {
          sid: orgcsResult.value,
          org: 'orgcs',
          instanceUrl: normalizeInstanceUrl(orgcsResult.url || ORGCS_URLS[0]),
          source: 'cookie',
          sourceUrl: orgcsResult.url
        };
      }
      if (org62Valid) {
        return {
          sid: org62Result.value,
          org: 'org62',
          instanceUrl: normalizeInstanceUrl(org62Result.url || ORG62_URLS[0]),
          source: 'cookie',
          sourceUrl: org62Result.url
        };
      }
    }

    if (org62Result.value) {
      const isOrg62Valid = await fetchAuthCheck(normalizeInstanceUrl(org62Result.url || ORG62_URLS[0]), org62Result.value);
      console.log('[CSA-BG] org62 auth check', { isOrg62Valid });
      if (isOrg62Valid) {
        return {
          sid: org62Result.value,
          org: 'org62',
          instanceUrl: normalizeInstanceUrl(org62Result.url || ORG62_URLS[0]),
          source: 'cookie',
          sourceUrl: org62Result.url
        };
      }
    }

    if (orgcsResult.value) {
      const isOrgcsValid = await fetchAuthCheck(normalizeInstanceUrl(orgcsResult.url || ORGCS_URLS[0]), orgcsResult.value);
      console.log('[CSA-BG] orgcs auth check', { isOrgcsValid });
      if (isOrgcsValid) {
        return {
          sid: orgcsResult.value,
          org: 'orgcs',
          instanceUrl: normalizeInstanceUrl(orgcsResult.url || ORGCS_URLS[0]),
          source: 'cookie',
          sourceUrl: orgcsResult.url
        };
      }
    }

    return { sid: null, org: null, instanceUrl: null, activeTabOrigin: null, source: 'none', error: 'No Salesforce sid cookie detected. Open Org62 or OrgCS and log in first.' };
  } catch (err) {
    console.error('[CSA-BG] autoDetectSid error:', err);
    return { sid: null, org: null, instanceUrl: null, activeTabOrigin: null, source: 'error', error: err.message };
  }
}

async function getSFCookie() {
  const { value } = await getCookieFromUrls(ORG62_URLS, 'sid');
  if (!value) {
    throw new Error('Not authenticated. Please log in to org62. Open org62 and log in first.');
  }
  return value;
}

async function fetchAuthCheck(baseUrl, sid) {
  try {
    const options = {
      method: 'GET',
      credentials: 'include',
      headers: {
        Accept: 'application/json'
      }
    };

    if (sid) {
      options.headers.Authorization = `Bearer ${sid}`;
    }

    const response = await fetch(`${baseUrl}/services/data/v${API_VERSION}/`, options);
    console.log('[CSA-BG] fetchAuthCheck', { url: `${baseUrl}/services/data/v${API_VERSION}/`, status: response.status });
    return response.ok;
  } catch (error) {
    console.error('[CSA-BG] fetchAuthCheck error', error);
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
  const url = `${instanceUrl}/services/data/v${API_VERSION}/query?q=${encoded}`;
  console.log('[CSA-BG] querySOQL', { url, sidPreview: sid?.slice(0, 8) + '...' });

  const res = await fetch(url, {
    method: 'GET',
    credentials: 'include',
    headers: {
      Authorization: `Bearer ${sid}`,
      'Content-Type': 'application/json'
    }
  });

  const text = await res.text();
  if (!res.ok) {
    console.error('[CSA-BG] querySOQL failed response', { status: res.status, statusText: res.statusText, text });
    throw new Error(`SOQL query failed (${res.status}): ${text}`);
  }
  return JSON.parse(text);
}

async function runQueryInSalesforceTab(query, instanceUrl, orgType) {
  const tab = await findSalesforceTab(orgType);
  if (!tab) {
    throw new Error(`No open Salesforce tab found for ${orgType || 'org62/orgcs'}. Open the org and retry.`);
  }

  const origin = new URL(tab.url).origin;
  console.log('[CSA-BG] runQueryInSalesforceTab', { tabId: tab.id, origin, instanceUrl, orgType });

  const results = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: async (queryText, urlOrigin) => {
      const response = await fetch(`${urlOrigin}/services/data/v${API_VERSION}/query?q=${encodeURIComponent(queryText)}`, {
        method: 'GET',
        credentials: 'include'
      });
      const text = await response.text();
      if (!response.ok) {
        throw new Error(`Query failed: ${response.status} ${response.statusText} ${text}`);
      }
      return JSON.parse(text);
    },
    args: [query, origin]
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

async function checkOrgStatus(orgType) {
  const urls = orgType === 'orgcs' ? ORGCS_URLS : ORG62_URLS;
  const urlPatterns = urls.map((url) => url.replace(/^https?:\/\//, '*://') + '/*');
  const tabOpen = await isTabOpen(urlPatterns);
  const cookieResult = await getCookieFromUrls(urls, 'sid');
  const cookieExists = Boolean(cookieResult.value);
  let authorized = false;

  if (cookieExists) {
    authorized = await fetchAuthCheck(normalizeInstanceUrl(cookieResult.url || urls[0]), cookieResult.value);
  }

  return {
    org: orgType,
    tabOpen,
    cookieExists,
    authorized,
    instanceUrl: normalizeInstanceUrl(cookieResult.url || urls[0]),
    lastChecked: new Date().toISOString()
  };
}

async function testConnection() {
  const [org62Status, orgcsStatus] = await Promise.all([
    checkOrgStatus('org62'),
    checkOrgStatus('orgcs')
  ]);

  const activeOrg = orgcsStatus.authorized ? 'orgcs' : org62Status.authorized ? 'org62' : null;

  return {
    org62Status,
    orgcsStatus,
    activeOrg,
    lastChecked: new Date().toISOString(),
    error: null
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
  chrome.alarms.create(HEARTBEAT_ALARM, { periodInMinutes: HEARTBEAT_INTERVAL_MIN });
  checkHeartbeat();
});

chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create(HEARTBEAT_ALARM, { periodInMinutes: HEARTBEAT_INTERVAL_MIN });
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
        org62Status: { org: 'org62', tabOpen: false, cookieExists: false, authorized: false, instanceUrl: null, lastChecked: null },
        orgcsStatus: { org: 'orgcs', tabOpen: false, cookieExists: false, authorized: false, instanceUrl: null, lastChecked: null },
        activeOrg: null,
        lastChecked: null,
        error: null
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
      const effectiveBaseUrl = baseUrl || detection.instanceUrl || detection.sourceUrl;

      if (!effectiveBaseUrl || !detection.sid) {
        sendResponse({ error: detection.error || 'Could not detect a valid Salesforce session. Run connection test and ensure org62/orgcs is open.' });
        return;
      }

      try {
        console.log('[CSA-BG] running query via cookie SID auth', { effectiveBaseUrl, sidPreview: detection.sid?.slice(0, 8) + '...' });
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
