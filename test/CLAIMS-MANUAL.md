# Manual claim coverage

C91 manual: the plugin-cut ordering claim is intentionally vague in the locked design; no automated test can verify an unspecified sort direction or tie-breaker until the design is clarified.

C92 manual: the what-if ranking-scope claim is intentionally vague in the locked design; no automated test can verify whether plugin cuts participate until the design is clarified.
C102 manual: the claim records a spec gap (section 5 item shape omits `importedBy`), not a behaviour; imported memory items carry `importedBy`, checked by the S2 import tests.
