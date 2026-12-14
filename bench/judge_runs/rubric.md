# Judging rubric (this is the exact text the tool would hand to the calling agent)

You get a claim taken from a draft, and passages from its cited source in which the claim's figures appear
(table passages include the header rows above them; units and scale such as "Millions of dollars", "(%)",
"(10^6 km)" are often stated only in a header). Decide, using ONLY these passages:

- supported: the passages state the claimed figure(s) for the same subject, the same metric, the same unit
  and the same time period or date. Honest rounding is fine when the claim signals it or the rounding is
  conventional ("about 6.3 billion" for 6,343.2 million; "nearly 428,000" for 427,598; "16.5%" for a ratio of 0.165).
  A unit conversion is fine only if it is exact arithmetic on what the passage states. Every figure in the
  claim must be supported for the claim to be supported.
- mismatch: the passages give a different value, unit, period, or subject for what the claim describes
  (e.g. the figure belongs to a neighbouring row, column, year, group, or is per-1,000 vs per-100,000,
  cm vs mm, kt vs mph, C vs F, millions vs billions, percent vs percentage points).
- unsupported: the passages neither confirm nor contradict the claim (the figure appears but about
  something else, or the subject is missing).

Be strict: if any figure, unit, period or subject does not line up, it is NOT supported.
