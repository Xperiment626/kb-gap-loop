# Single sign-on (internal guide, owner: Security)

SSO is available on the Business plan only.

Tasko supports SAML 2.0 with Okta, Microsoft Entra ID and Google Workspace. An admin sets it up in Settings > Security > SSO by uploading the identity provider metadata XML.

After SSO is enabled, admins can turn on "Require SSO" so members can no longer sign in with a password. Guests are exempt from Require SSO.

SCIM user provisioning is available for Okta and Entra ID.
