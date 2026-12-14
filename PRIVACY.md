# Privacy

CiteReceipt runs on your own machine, or on a server you run.

**What it sends.** Only HTTP requests to the pages you ask it to check, plus each site's `robots.txt`. Every request identifies itself as `CiteReceipt/0.1 (+https://github.com/citereceipt/citereceipt; verification bot)`. It sends no telemetry, analytics or crash reports, and makes no other network calls.

**What it stores.** Receipts are saved in `~/.citereceipt/receipts`, or in `$CITERECEIPT_HOME/receipts` if you set that variable. A receipt holds:
- your claims and their verdicts;
- the reasons for each verdict;
- content hashes of the pages read;
- quotes of 300 characters or fewer.

It never stores full page text, and it never stores text you supply as `sourceText`. Delete the folder to delete every receipt.

**In memory.** While the MCP server runs, it keeps the evidence passages for an audit for up to one hour, so your agent can page through them. They are never written to disk.

**Development cache.** If you set `CITERECEIPT_CACHE_DIR`, fetched page text is cached in that folder so repeated test runs don't fetch again. The cache is off by default.

**Hosted version.** If a hosted version is offered later, it will have its own privacy notice, written before launch.
