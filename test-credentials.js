// Public Widevine UAT test credentials (Shaka Packager tutorial). Development only.
// keyId/key/psshBox come from license.uat.widevine.com/cenc/getcontentkey/widevine_test for
// content_id 7465737420636f6e74656e74206964 ("test content id"), signer widevine_test.
export const WIDEVINE_TEST = {
  keySystem: 'com.widevine.alpha',
  licenseUrl: 'https://proxy.uat.widevine.com/proxy?provider=widevine_test',
  keyId: 'abba271e8bcf552bbd2e86a434a9a5d9',
  key: '69eaa802a6763af979e8d1940fb88392',
  psshBox: 'AAAAN3Bzc2gAAAAA7e+LqXnWSs6jyCfc1R0h7QAAABciD3Rlc3QgY29udGVudCBpZEjj3JWbBg==',
};