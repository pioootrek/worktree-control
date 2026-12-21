/**
 * The controller's provider lifetime. The isolated proof composition and its cookie Knowledge
 * application were removed with the cookie `/api/knowledge` envelope (D3-3b).
 */
export { createControllerAuthentication, CONTROLLER_AUTHENTICATION_POLICY, type ControllerAuthenticationOptions } from "./authentication-provider-lifetime";
