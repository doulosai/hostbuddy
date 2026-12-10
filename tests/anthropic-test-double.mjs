/**
 * Stand-in for @anthropic-ai/sdk at the messages.create boundary.
 *
 * The shipped SDK (0.51.0) posts /v1/messages and, for a JSON response,
 * returns the parsed body unchanged (internal/parse.js defaultParseResponse).
 * This double returns that same Message shape. It does not implement the model.
 */

let responder = async function () {
  throw new Error("Anthropic test double has no responder");
};

export function setAnthropicResponder(fn) {
  responder = fn;
}

export default class Anthropic {
  constructor(options) {
    this._options = options || {};
    this.messages = {
      create: (body, requestOptions) => responder(body, requestOptions),
    };
  }
}
