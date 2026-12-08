'use strict';

class HelloError extends Error {
  constructor(message, code, hresult) {
    super(message);
    this.name = 'HelloError';
    this.code = code;
    this.hresult = hresult;
  }
}

module.exports = { HelloError };
