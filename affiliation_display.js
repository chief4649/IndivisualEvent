"use strict";

function halfwidthAffiliation(value) {
  return typeof value === "string"
    ? value.replace(/[\uFF21-\uFF3A\uFF41-\uFF5A]/g, (letter) => String.fromCharCode(letter.charCodeAt(0) - 0xFEE0))
    : value;
}

module.exports = { halfwidthAffiliation };
