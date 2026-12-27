/** Untrusted text for a terminal: a control or bidirectional character is written as its code. */
export const visible = (value: string) => value.replace(/[\u0000-\u0008\u000a-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, character =>
  `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
