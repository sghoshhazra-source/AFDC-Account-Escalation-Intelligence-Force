## Make sure to cache the redundant queries to improve performance 

## Caching strategy (chrome.storage.local, 1-hour TTL)

* Redundant/expensive lookups (the OrgCS Case→AccountId sets, Momentum/Red resolutions, and the org62 risk counts) are cached in `chrome.storage.local` with a **1-hour TTL**, so the numbers do not shift while the user clicks View / drills through panels.
* The dashboard shows a **"Last refreshed at"** timestamp reflecting when the cached data was loaded.
* A full refresh (clearing the cache) happens **only** when the user clicks **Refresh data**.
* The org62 `Renewal_Risk_Assessment__c` risk queries are **lazy** — they run only when the user clicks the **Total Risk Accounts** count/tab or its **View Details**, never on every tab/scope/time change. The OrgCS account IDs needed for the `Account_ID__c IN (...)` clause are fetched once, cached, and reused across the risk count and drill-down.


## Global Tab Filter (applies to every panel)

* **org62 — Agentforce tab:** `Product_Topic__r.Name LIKE '%Agentforce%'`
* **org62 — Data Cloud tab:** `Product_Topic__r.Name LIKE '%Data Cloud%'`
* **OrgCS — Agentforce tab:** `(Cloud__c LIKE '%Agentforce%' OR Project__c LIKE '%Agentforce%')`
* **OrgCS — Data Cloud tab:** `(Cloud__c LIKE '%Data Cloud%' OR Project__c LIKE '%Data Cloud%')`

Redundant query :

    SELECT AccountId FROM Case
    WHERE (Cloud__c LIKE '%Agentforce%' OR Project__c LIKE '%Agentforce%')
      AND Preferred_Shift__c != 'JP'
      AND support_available_timezone__c != '(GMT+09:00) Japan Standard Time (Asia/Tokyo)'


    SELECT AccountId FROM Case
    WHERE (Cloud__c LIKE '%Data Cloud%' OR Project__c LIKE '%Data Cloud%')
      AND Preferred_Shift__c != 'JP'
      AND support_available_timezone__c != '(GMT+09:00) Japan Standard Time (Asia/Tokyo)'

For `Renewal_Risk_Assessment__c`-driven panels in org62 (no Product_Topic lookup), scope the product by joining through the account's cases.

**Non-JP filter — OrgCS Case queries ONLY:**
```sql
AND Preferred_Shift__c != 'JP'
AND support_available_timezone__c != '(GMT+09:00) Japan Standard Time (Asia/Tokyo)'
```
> ⚠️ These two fields (`Preferred_Shift__c`, `support_available_timezone__c`) exist on `Case` **only in OrgCS**, NOT in org62. Adding them to an org62 Case query fails with `INVALID_FIELD: No such column 'Preferred_Shift__c' on entity 'Case'`. Verified live. Apply the non-JP filter only to OrgCS Case queries; omit it entirely on org62 (e.g. the `Renewal_Risk_Assessment__c` account-ID fetch, which is org62-only).

## Hyperlink Construction

* **org62 Lightning:** `https://org62.lightning.force.com/lightning/r/Account/{AccountId}/view`
* **org62 Classic fallback:** `https://org62.my.salesforce.com/{AccountId}`
* **org62 Case link:** `https://org62.lightning.force.com/lightning/r/Case/{CaseId}/view`
* **org62 Red Account record:** `https://org62.lightning.force.com/lightning/r/Red_Account__c/{Id}/view`
* **OrgCS Lightning:** `https://orgcs.lightning.force.com/lightning/r/Account/{AccountId}/view`
* **OrgCS Classic fallback:** `https://orgcs.my.salesforce.com/{AccountId}`
* **OrgCS Case link:** `https://orgcs.lightning.force.com/lightning/r/Case/{CaseId}/view`
* **OrgCS Red Account (external object):** `https://orgcs.lightning.force.com/lightning/r/Red_Account__x/{Id}/view`, or use its built-in `DisplayUrl` field directly.

# Panel-by-Panel Specification

## P1 — Number of Risk Accounts (KPI → Top 10)

`Account_ID__c` is a plain text field (not a true Lookup/Reference type), and SOQL only allows a semi-join subquery `(IN(SELECT...))` when the outer field is an ID/reference field. Since `Account_ID__c` is text, it can't be used that way.

You have to split it into two separate queries and manually feed the results across, like this: 

Step 1 — get the account IDs from Case:

```
SELECT AccountId FROM Case
WHERE Product_Topic__r.Name LIKE '%Agentforce%'
  AND Preferred_Shift__c != 'JP'
  AND support_available_timezone__c != '(GMT+09:00) Japan Standard Time (Asia/Tokyo)'
   ```

  Step 2 — plug those IDs into a literal IN list against the risk object:

```
SELECT COUNT_DISTINCT(Account_ID__c) riskAccts
FROM Renewal_Risk_Assessment__c
WHERE At_Risk_Status__c != null
AND Account_ID__c IN ('001xx000003ABCD','001xx000003EFGH', ...)
```
**OrgCS** — Red Account + Momentum status:

### *Red Account* : 

SELECT Red_Account__c, Name__c, Days_Red__c, Issue__c, DisplayUrl
FROM Red_Account__x

### *Momentum Account* :

SELECT Id, Name, AX_Momentum_Account__c
FROM Account
WHERE  AX_Momentum_Account__c ='Approved'
----

SELECT Id, Name, AX_Momentum_Account__c
FROM Account
WHERE  AX_Momentum_Account__c ='Approved'   AND Id IN (
    SELECT AccountId FROM Case
    WHERE (Cloud__c LIKE '%Agentforce%' OR Project__c LIKE '%Agentforce%')
      AND Preferred_Shift__c != 'JP'
      AND support_available_timezone__c != '(GMT+09:00) Japan Standard Time (Asia/Tokyo)')
LIMIT 10

Allow interactable filters to choose between Red Account and Momentum 


#### for red account :

get the Agentforce/non-JP account IDs from Case: (redundant cache it)

SELECT AccountId FROM Case
WHERE (Cloud__c LIKE '%Agentforce%' OR Project__c LIKE '%Agentforce%')
  AND Preferred_Shift__c != 'JP'
  AND support_available_timezone__c != '(GMT+09:00) Japan Standard Time (Asia/Tokyo)'

#### Pass the ids :

SELECT Red_Account__c, Name__c, Days_Red__c, Issue__c, DisplayUrl
FROM Red_Account__x
WHERE Red_Account__c IN ('001xx000003ABCD','001xx000003EFGH', ...)
LIMIT 10

## OrgCS Momentum account query
In practice this is best done in two steps: first fetch the Account IDs from Case, then query Account records using `IN`.

```
SELECT Id
FROM Account
WHERE AX_Momentum_Account__c = 'Approved'
  AND Id IN ('001xx000003ABCD','001xx000003EFGH', ...)
LIMIT 10
```

Use JavaScript to extract the list of account IDs from the case query and pass them into the Account query.

## Cases with no update in the last 3/2 days
Select `Age_days__c` and sort by it descending so the most-aged stale cases surface first.
```
SELECT Id, CaseNumber, Subject, Status, Priority, Age_days__c, AccountId, Account.Name, OwnerId, CreatedDate
FROM Case
WHERE IsClosed = false
  AND Id NOT IN (
    SELECT ParentId
    FROM EmailMessage
    WHERE MessageDate >= LAST_N_DAYS:3
  )
  AND Id NOT IN (
    SELECT ParentId
    FROM CaseComment
    WHERE CreatedDate >= LAST_N_DAYS:2
  )
  AND (
    Cloud__c LIKE '%Agentforce%'
    OR Cloud__c LIKE '%Data Cloud%'
    OR Project__c LIKE '%Agentforce%'
    OR Project__c LIKE '%Data Cloud%'
  )
  AND Severity_Level__c IN('Level 1 - Critical','Level 2 - Urgent')
ORDER BY Age_days__c DESC NULLS LAST
LIMIT 10
```

Load this once when the user clicks Agentforce or Data Cloud for the first time.

## Org62 risk assessment detail query
Use JavaScript to compute the distinct account count in the UI rather than in SOQL.

```
SELECT Id, Name, Account_ID__c, Account_Name__c,
       At_Risk_Status__c, At_Risk_Attrition_Reason__c,
       Key_Risk_Category__c, Final_Risk_Cat__c,
       Reason_Code__c, Sub_Reason_Code__c,
       Risk_Detail__c, Risk_Factors__c, Renewal_Risks__c, Risk_Mitigation_Plan__c,
       Attrition_Amount__c, Original_Attrit_Estimate__c,
       Revised_Original_Attrit_Estimate__c, Saved_Amount__c,
       Forecasted_Change_in_ACV__c,
       Assessment_Date__c, Assessment_Status__c
FROM Renewal_Risk_Assessment__c
WHERE Account_ID__c IN ('001xx000003ABCD','001xx000003EFGH', ...)
  AND At_Risk_Status__c != null
ORDER BY Assessment_Date__c DESC
```

Compute the distinct `Account_ID__c` count in JS and display the top N records in the side panel.

## Top N account IDs
Use the existing top-N selector to load the top accounts across filters.

- First scope: Agentforce or Data Cloud
- Second scope: All Accounts / Momentum / Red Accounts

Use JavaScript to apply both scopes in the panel query as the user switches.

## Panel 1 — Total Risk Accounts
Load more data in the side panel on click of View Details. Show the total count of distinct accounts and top N risk assessment rows with their risk labels.

## Top issue trend
Cluster the Subject + Description of the top N accounts using Claude API, then render the result as a chart or summary for the side panel.

## Top escalations
Show `Escalation_Reason__c` values and cluster top escalation reasons with time-series trend data in the side panel.

## Notes
- The dashboard should use the same top-N input for account selection.
- Highlight cases with no update in the last 3 days in the detail panel.
- For the no-update panel, use 5 days as the display label but the underlying query uses 3 days for emails and 2 days for comments.

## P2 — Top Open Cases by Account (KPI → Top 10)

**Org^2:**
```soql
SELECT AccountId, Account.Name, COUNT(Id) openCases
FROM Case
WHERE IsClosed = false
  AND Product_Topic__r.Name LIKE '%Agentforce%'
  AND support_available_timezone__c != '(GMT+09:00) Japan Standard Time (Asia/Tokyo)'
GROUP BY AccountId, Account.Name
ORDER BY COUNT(Id) DESC
LIMIT 10
```

**OrgCS:**
```soql
SELECT AccountId, Account.Name, COUNT(Id) openCases
FROM Case
WHERE IsClosed = false
  AND (Cloud__c LIKE '%Agentforce%' OR Project__c LIKE '%Agentforce%')
  AND Preferred_Shift__c != 'JP'
  AND support_available_timezone__c != '(GMT+09:00) Japan Standard Time (Asia/Tokyo)'
GROUP BY AccountId, Account.Name
ORDER BY COUNT(Id) DESC
LIMIT 10
```

## P3 — Accounts with Most Sev1s per 7d / 30d / 90d 

Make interactable with the time spans 

**org62:**
```sql
SELECT AccountId, Account.Name, COUNT(Id) sev1Count
FROM Case
WHERE Severity_Level__c = 'Level 1 - Critical'
  AND CreatedDate = LAST_N_DAYS:7          /* 30 / 90 per toggle */
  AND Product_Topic__r.Name LIKE '%Agentforce%'
  AND support_available_timezone__c != '(GMT+09:00) Japan Standard Time (Asia/Tokyo)'
GROUP BY AccountId, Account.Name
ORDER BY COUNT(Id) DESC
LIMIT 10
```

**OrgCS:**
```sql
SELECT AccountId, Account.Name, COUNT(Id) sev1Count
FROM Case
WHERE Severity_Level__c = 'Level 1 - Critical'
  AND CreatedDate = LAST_N_DAYS:7
  AND (Cloud__c LIKE '%Agentforce%' OR Project__c LIKE '%Agentforce%')
  AND Preferred_Shift__c != 'JP'
  AND support_available_timezone__c != '(GMT+09:00) Japan Standard Time (Asia/Tokyo)'
GROUP BY AccountId, Account.Name
ORDER BY COUNT(Id) DESC
LIMIT 10
```

## P4 — Most Open Sev1s / Sev2s by Scope (SCOPE toggle)

**OrgCS base:**
```sql
SELECT AccountId, Account.Name, COUNT(Id) sevCount
FROM Case
WHERE IsClosed = false
  AND Severity_Level__c = 'Level 1 - Critical'
  AND (Cloud__c LIKE '%Agentforce%' OR Project__c LIKE '%Agentforce%')
  AND Preferred_Shift__c != 'JP'
  AND support_available_timezone__c != '(GMT+09:00) Japan Standard Time (Asia/Tokyo)'
  /* + scope predicate below */
GROUP BY AccountId, Account.Name
ORDER BY COUNT(Id) DESC
LIMIT 10
```
OrgCS scope predicates:
* **Red Account:** NOT a Case predicate — `Account.Open_Red_Account__c` does not exist. Resolve red accounts via a two-step flow: collect matching case `AccountId`s, then query the `Red_Account__x` external object with `Red_Account__c IN (<those AccountIds>)` (see P4 query above).
* **Momentum Account:** `AND Account.AX_Momentum_Account__c = 'Approved'` (or `IN ('Not Approved','Exited Early')` for at-risk momentum — confirm which with the business)
* **Risk Account:** not available in OrgCS as an independent signal — would currently overlap Red/Momentum (see Open Questions)

## P5 — Most Escalations by Account

**OrgCS:**
```soql
SELECT Id, CaseNumber, Subject, Description, Status, ClosedDate,
       AccountId, Account.Name, Escalated_Status__c, Escalation_Reason__c,
       GUS_Investigation_Number__c, Bug__c, IR__c
FROM Case
WHERE IsEscalated = true
  AND (Cloud__c LIKE '%Agentforce%' OR Project__c LIKE '%Agentforce%')
  AND Preferred_Shift__c != 'JP'
  AND support_available_timezone__c != '(GMT+09:00) Japan Standard Time (Asia/Tokyo)'
ORDER BY Management_Escalation_Count__c DESC NULLS LAST
LIMIT 50
```
KPI/leaderboard version: 

which account has the most cases escalated right now 

```soql
SELECT AccountId, Account.Name, COUNT(Id) escCases
FROM Case
WHERE IsEscalated = true
  AND (Cloud__c LIKE '%Agentforce%' OR Project__c LIKE '%Agentforce%')
  AND Preferred_Shift__c != 'JP'
  AND support_available_timezone__c != '(GMT+09:00) Japan Standard Time (Asia/Tokyo)'
GROUP BY AccountId, Account.Name
ORDER BY COUNT(Id) DESC
LIMIT 10
```

which account has racked up the most escalation activity historically
**OrgCS:**

```soql
SELECT AccountId, Account.Name, SUM(Management_Escalation_Count__c) totalEscalations
FROM Case
WHERE (Cloud__c LIKE '%Agentforce%' OR Project__c LIKE '%Agentforce%')
  AND Preferred_Shift__c != 'JP'
  AND support_available_timezone__c != '(GMT+09:00) Japan Standard Time (Asia/Tokyo)'
GROUP BY AccountId, Account.Name
ORDER BY SUM(Management_Escalation_Count__c) DESC NULLS LAST
LIMIT 10
```
>>> CREATE A PANEL TO UNDERSTAND THE TREND OF ESCALATION REASON OVER 7d / 30d / 90d 

## P6 — Sev1 Issue Clusters (AI/text clustering + SCOPE toggle) --> Cluster this to top 10 

**OrgCS data pull (full detail incl. comments, matches user's supplied query pattern):**
```sql
SELECT
  Id, CaseNumber, Subject, Status, ClosedDate,
  Case_Cause__c, Sub_cause__c, CaseRoutingTaxonomy__r.Name,
  Preferred_Shift__c, support_available_timezone__c,
  Account.Name, Owner.Name,
  Description, Escalated_Status__c, Escalation_Reason__c,
  GUS_Investigation_Number__c, Bug__c, IR__c,
  (SELECT Id, CommentBody, CreatedDate, IsPublished FROM CaseComments ORDER BY CreatedDate ASC)
FROM Case
WHERE Severity_Level__c = 'Level 1 - Critical'
  AND CaseRoutingTaxonomy__r.Name LIKE '%Agentforce%'
  AND Preferred_Shift__c != 'JP'
  AND support_available_timezone__c != '(GMT+09:00) Japan Standard Time (Asia/Tokyo)'
  /* + scope predicate (Red / Momentum / Risk) */
LIMIT 200
```

**Clustering implementation options (either org, pick one):**
1. Cluade api -based: send `Subject + Description` to Cluade api with prompt instructions that returns a normalized `issue_theme` label; store on a helper field or summary object; dashboard does `GROUP BY issue_theme`.
2. External embeddings + clustering: export → embed (sentence-transformer) → cluster (HDBSCAN/k-means) → label clusters via TF-IDF → write `{theme, count, exemplar_case_ids}` to a helper object on schedule.
3. Lightweight keyword-bucket dictionary as a fast v1 (e.g. "timeout/latency"→Performance, "auth/login/SSO"→Access , Agentforce specific issues (fine tuning , agent latency, coworker )  , data cloud specific issues (retriever , Rag , Companion org ) ).


*Panel output:** `Issue Theme | Case Count | Example Accounts (linked)`, sorted by count desc. Recompute nightly.

## P7 — Case Trend with Top Issues (finer-grained keywords)

**Scope:** All / Red / Momentum / Risk (per-org availability as noted above), plus "All" option.

*OrgCS trend:**
```sql
SELECT DAY_ONLY(CreatedDate) d, COUNT(Id) c
FROM Case
WHERE (Cloud__c LIKE '%Agentforce%' OR Project__c LIKE '%Agentforce%')
  AND CreatedDate = LAST_N_DAYS:90
  AND Preferred_Shift__c != 'JP'
  AND support_available_timezone__c != '(GMT+09:00) Japan Standard Time (Asia/Tokyo)'
GROUP BY DAY_ONLY(CreatedDate)
ORDER BY DAY_ONLY(CreatedDate)
```

Top-issues list reuses the P6 clustering pipeline at finer granularity, across all severities for the selected scope (not just Sev1).

## Reference — org62 equivalent of the user's exact OrgCS-style query

```sql
SELECT
  Id, CaseNumber, Subject, Status, ClosedDate,
  Case_Cause__c, Sub_cause__c, CaseRoutingTaxonomy__r.Name,
  Case_Owner_Manager_Custom__c, Preferred_Shift__c,
  support_available_timezone__c,
  Account.Name, Owner.Name,
  Description, Escalated_Status__c, Escalation_Reason__c,
  GUS_Investigation_Number__c, Bug__c, IR__c,
  (SELECT Id, CommentBody, CreatedDate, IsPublished FROM CaseComments ORDER BY CreatedDate ASC)
FROM Case
WHERE CaseRoutingTaxonomy__r.Name LIKE '%Agentforce%'
  AND Preferred_Shift__c != 'JP'
  AND support_available_timezone__c != '(GMT+09:00) Japan Standard Time (Asia/Tokyo)'
LIMIT 200
```

---


* **Severity, escalation basics, and non-JP filters** — reliable in both orgs, safe to reuse the same query shape.
* **Agentforce/Data Cloud product filter** — org62 uses `Product_Topic__r.Name`; OrgCS uses `Cloud__c`/`Project__c` (and possibly `CaseRoutingTaxonomy__r.Name` too). Do not swap these between orgs.
* **Momentum Account** — OrgCS only. Not usable in org62 without adding a new field there.
* **Risk Account / T-12 Review** — org62 only. Not usable in OrgCS without adding a new object there. This is the source of the Risk-Account-scope overlap problem in OrgCS.
