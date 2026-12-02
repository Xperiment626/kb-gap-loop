# Public API (internal reference, owner: Platform)

API tokens are created in Profile > API tokens. Tokens inherit the permissions of the member who created them.

Rate limits: 100 requests per minute per token on Team, 300 per minute on Business. The Free plan has no API access. Requests over the limit get HTTP 429 with a Retry-After header.
