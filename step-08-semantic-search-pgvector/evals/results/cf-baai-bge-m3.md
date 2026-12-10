# Retrieval eval: @cf/baai/bge-m3

Run 2026-12-10T18:10:52.385Z. Threshold in use: 0.58.

**found in top 3: 10/10, abstained correctly: 2/2, false abstentions: 0**

| id | company | expected | top 3 (document, line, similarity) | result |
| --- | --- | --- | --- | --- |
| h1 | harbor | discounts 1 | discounts 1 (0.685); discounts 2 (0.573); discounts 3 (0.539) | ok |
| h2 | harbor | discounts 2 | discounts 2 (0.670); discounts 1 (0.594); discounts 3 (0.549) | ok |
| h3 | harbor | returns 2 | returns 2 (0.728); returns 1 (0.513); discounts 1 (0.503) | ok |
| h4 | harbor | credit-terms 1 | credit-terms 1 (0.788); credit-terms 4 (0.662); credit-terms 3 (0.642) | ok |
| h5 | harbor | credit-terms 5 | credit-terms 5 (0.741); credit-terms 1 (0.641); credit-terms 2 (0.594) | ok |
| h6 | harbor | abstain | returns 3 (0.434); credit-terms 1 (0.429); returns 5 (0.416) | ok |
| r1 | ridgeline | discounts 1 | discounts 1 (0.666); discounts 2 (0.583); returns 3 (0.515) | ok |
| r2 | ridgeline | discounts 3 | discounts 3 (0.697); discounts 5 (0.505); discounts 1 (0.502) | ok |
| r3 | ridgeline | returns 2 | returns 2 (0.651); returns 3 (0.541); returns 1 (0.485) | ok |
| r4 | ridgeline | returns 3 | returns 3 (0.671); returns 1 (0.622); returns 4 (0.565) | ok |
| r5 | ridgeline | credit-terms 2 | credit-terms 2 (0.670); returns 3 (0.563); credit-terms 3 (0.531) | ok |
| r6 | ridgeline | abstain | discounts 2 (0.510); discounts 1 (0.470); returns 3 (0.464) | ok |

## Threshold sweep

| threshold | found in top 3 | abstained correctly | false abstentions |
| --- | --- | --- | --- |
| 0.05 | 10/10 | 0/2 | 0 |
| 0.10 | 10/10 | 0/2 | 0 |
| 0.15 | 10/10 | 0/2 | 0 |
| 0.20 | 10/10 | 0/2 | 0 |
| 0.25 | 10/10 | 0/2 | 0 |
| 0.30 | 10/10 | 0/2 | 0 |
| 0.35 | 10/10 | 0/2 | 0 |
| 0.40 | 10/10 | 0/2 | 0 |
| 0.45 | 10/10 | 1/2 | 0 |
| 0.50 | 10/10 | 1/2 | 0 |
| 0.55 | 10/10 | 2/2 | 0 |
| 0.60 | 10/10 | 2/2 | 0 |
| 0.65 | 10/10 | 2/2 | 0 |
| 0.70 | 3/10 | 2/2 | 7 |
| 0.75 | 1/10 | 2/2 | 9 |
| 0.80 | 0/10 | 2/2 | 10 |
| 0.85 | 0/10 | 2/2 | 10 |

## Product codes: by meaning versus by words

| company | query | expected | by meaning (top 1, similarity, passes threshold) | by words (exact code) |
| --- | --- | --- | --- | --- |
| harbor | HS-ROPE-10 | HS-ROPE-10 | HS-ROPE-10 (0.454, yes) | HS-ROPE-10 |
| harbor | do we stock HS-CLEAT-S | HS-CLEAT-S | HS-CLEAT-S (0.437, no) | HS-CLEAT-S |
| ridgeline | RR-RUG-02 price | RR-RUG-02 | RR-RUG-02 (0.399, no) | RR-RUG-02 |
