const SF_BASE_URL = 'https://orgcs.my.salesforce.com';
const GUS_BASE_URL = 'https://gus.my.salesforce.com';
const GUS_LIGHTNING_URL = 'https://gus.lightning.force.com';
const HEARTBEAT_ALARM = 'auth-heartbeat';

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
    throw new Error('Not authenticated. Please log in to orgcs.my.salesforce.com first.');
  }
  return value;
}

async function getGUSCookie() {
  return getCookie(GUS_BASE_URL, 'sid');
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

async function isTabOpen(urlPatterns) {
  const tabs = await chrome.tabs.query({ url: urlPatterns });
  return tabs.length > 0;
}

async function testConnection() {
  const sfCookie = await getCookie(SF_BASE_URL, 'sid');
  const gusCookie = await getCookie(GUS_BASE_URL, 'sid');
  const sfTabOpen = await isTabOpen(['*://orgcs.my.salesforce.com/*']);
  const gusTabOpen = await isTabOpen(['*://gus.lightning.force.com/*', '*://gus.my.salesforce.com/*']);
  const sfAuthorized = sfCookie ? await fetchAuthCheck(SF_BASE_URL) : false;
  const gusAuthorized = gusCookie ? await fetchAuthCheck(GUS_BASE_URL) : false;

  return {
    sfCookieExists: Boolean(sfCookie),
    gusCookieExists: Boolean(gusCookie),
    sfTabOpen,
    gusTabOpen,
    sfAuthorized,
    gusAuthorized,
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
});
