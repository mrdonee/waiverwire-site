// Placeholders: don't load extension/ itself. infra/package_extension.py builds dist/<stage>/ with these filled in
// from that stage's stack outputs (ApiUrl, SignInDomain, ExtensionClientId). None of them are secrets: the app
// client is public (no secret) and uses PKCE, and the API checks every call's Cognito token.
export const API_URL = "https://jzma4rf2mi.execute-api.us-west-2.amazonaws.com";
export const COGNITO_DOMAIN = "https://waiverwire-dev-032424782214.auth.us-west-2.amazoncognito.com";
export const CLIENT_ID = "1qo7p7eue136cm2u7ihsfhb37k";
export const GOOGLE_SIGN_IN = true;  // the stack's GoogleSignIn output: show "Continue with Google"
export const EMAIL_SIGN_IN = false;  // the stack's EmailSignIn output: show "Sign in with email" (off on prod)
export const ESPN_BASE = "https://lm-api-reads.fantasy.espn.com/apis/v3/games/ffl";
export const DEFAULT_LEAGUE = "";
export const WEB_APP_URL = "https://mrdonee.github.io/waiverwire-site/app-dev/";  // the phone web app, for invite links (cdk.json webUrls)
export const APP_URL = "https://mrdonee.github.io/waiverwire-site/app-dev/";  // the web app's address (web/build.py)
