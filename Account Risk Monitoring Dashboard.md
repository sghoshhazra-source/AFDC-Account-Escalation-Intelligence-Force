####
This document redesigns the account-risk dashboard into a two-tab, product-scoped view (Agentforce / Data Cloud) with the manager view removed. The top row is a strip of clickable KPI counters; each counter drills into a Top-10 account list with hyperlinked Salesforce account pages. Below sit the analytical panels: severity leaderboards with 7/30/90-day windows, an escalation leaderboard, an AI-clustered Sev1 issue panel, and a case-trend panel. All Case-level queries additionally exclude Japan-shift/timezone cases in both orgs.

*Severity* is a picklist, not a number, in both orgs: Severity_Level__c = Level 1 - Critical, Level 2 - Urgent, Level 3 - High, Level 4 - Medium. “Sev1” = Level 1 - Critical; “Sev2” = Level 2 - Urgent.

“Red Account” is real in both orgs, but implemented differently. org62 has a custom object Red_Account__c (lookup to Account, Stage__c lifecycle). OrgCS instead has an external object Red_Account__x whose Red_Account__c field holds the Account Id — there is no Account.Open_Red_Account__c boolean. Red accounts are resolved by first collecting matching case AccountIds, then querying Red_Account__x with Red_Account__c IN (<those AccountIds>).

“Momentum Account” exists ONLY in OrgCS — Account.AX_Momentum_Account__c picklist (Approved, Graduated, Exited Early, Not Approved, Qualifying for Readiness, Pending OU Prioritization). 

“Risk Account” / T-12 Review exists ONLY in org62 — Renewal_Risk_Assessment__c. Confirmed absent in OrgCS (no object matching %Risk% or %Renewal%).


┌───────────────────────────────────────────────────────────────────────┐
│   [ Agentforce ]   [ Data Cloud ]        (Manager View — REMOVED)       │
│   Active tab sets the global filter:                                    │
│   org62: Product_Topic__r.Name LIKE '%Agentforce%' / '%Data Cloud%'     │
│   OrgCS: Cloud__c/Project__c LIKE '%Agentforce%' / '%Data Cloud%'       │
└───────────────────────────────────────────────────────────────────────┘
                                   │
      ┌────────────────────────────┴─────── TOP KPI STRIP (click count → Top‑10 list) ──┐
      ▼               ▼                 ▼                  ▼                    ▼
┌───────────┐ ┌──────────────┐ ┌───────────────┐ ┌─────────────────┐ ┌───────────────┐
│ P1        │ │ P2           │ │ P3            │ │ P4              │ │ P5            │
│ # Risk    │ │ Top Open     │ │ Most Sev1s    │ │ Most Open       │ │ Most          │
│ Accounts  │ │ Cases by     │ │ per 7/30/90d  │ │ Sev1/Sev2 by    │ │ Escalations   │
│ (count)   │ │ Account      │ │ [7d 30d 90d]  │ │ SCOPE toggle    │ │ by Account    │
└─────┬─────┘ └──────┬───────┘ └──────┬────────┘ └───────┬─────────┘ └──────┬────────┘
      │              │                │                  │                   │
      ▼              ▼                ▼                  ▼                   ▼
  Top‑10 accts   Top‑10 accts     Top‑10 accts       Top‑10 accts        Top‑10 accts
  Name + ID +    Name + ID +      Name + ID +        Name + ID +         Name+ID+
  🔗 SF link     🔗 SF link       🔗 SF link         🔗 SF link          🔗 SF link
      │
      └── org62: https://org62.lightning.force.com/lightning/r/Account/{AccountId}/view
      └── OrgCS: https://orgcs.lightning.force.com/lightning/r/Account/{AccountId}/view

      ┌───────────────────────── LOWER ANALYTICAL PANELS ────────────────────────────┐
      ▼                           use the claude api for issues                     ▼
┌──────────────────────────────────┐        ┌────────────────────────────────────────┐
│ P6  Sev1 Issue Clusters          │        │ P7  Case Trend + Top Issues (fine‑grain) │
│ Scope toggle: Red / Momentum /   │        │ Scope: All / Red / Momentum / Risk       │
│ Risk. AI clusters Subject+Desc,  │        │ Time series of case volume + smaller     │
│ sorted by case count.            │        │ keyword themes than P6.                   │
└──────────────────────────────────┘        └────────────────────────────────────────┘

SCOPE TOGGLE (used by P4, P6, P7):  ( ● Red Account ) ( ○ Momentum — OrgCS only ) ( ○ Risk Account — org62 only )

ALL PANELS also exclude Japan shift/timezone cases (both orgs):
  AND Preferred_Shift__c != 'JP'
  AND support_available_timezone__c != '(GMT+09:00) Japan Standard Time (Asia/Tokyo))

## Org status indicators for external users
This dashboard now shows live org connection health for both org62 and orgcs using simple status icons:

- 🟢 online — the org tab is open and authenticated
- 🟡 auth only — a valid session cookie exists but the org tab is not currently open
- 🔴 offline — no valid Salesforce session was detected for that org

These indicators help external users confirm whether the extension can query the org before refreshing data.

## Prototype implementation
This workspace includes a Chrome extension prototype built from the dashboard design and `queries.md` templates.

- `background.js` now targets `https://org62.lightning.force.com/` for Salesforce session checks.
- `popup.js` generates org62 SOQL queries using the same product filters and non-JP rule.
- `popup.html` exposes a Claude API key field and issue cluster runner.
- `queries.md` is the source for query templates, org62 filters, and latency-aware limit=10 behavior.

Design reference: ![Prototype](Gemini_Generated_Image_dfbptldfbptldfbp.png)

