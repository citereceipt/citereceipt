# CiteReceipt

Use the CiteReceipt tools before you hand over any draft that contains cited figures.

1. Call `audit_report` with the draft's Markdown, or call `verify_claims` with specific claims.
2. Read the deterministic flags:
   - `source_unavailable`: the source was not read;
   - `not_found`: none of the claim's figures is on the cited page;
   - `no_source`: the figure has no citation.
3. Judge every `needs_judgment` packet against the rubric in the response, using only its passages. Answer `supported`, `mismatch` or `unsupported`, then call `record_judgments`.
4. Fix the draft, and say which figures could not be verified. Never call a figure verified unless its recorded verdict is `supported`.
