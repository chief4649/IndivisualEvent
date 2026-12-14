"use strict";

// Only explicitly confirmed identities belong here; never infer surname changes.
const IDENTITY_GROUPS = [
  ["MOREGARDH Truls", "MOREGARD Truls"],
  ["FALCK Mattias", "KARLSSON Mattias"],
];

function normalizedNameKey(value) {
  return (String(value || "").normalize("NFKC").toLowerCase().replace(/['\u2019]/g, "").match(/[\p{L}\p{N}]+/gu) || []).sort().join(" ");
}

const groupsByName = new Map();
for (const group of IDENTITY_GROUPS) {
  for (const name of group) groupsByName.set(normalizedNameKey(name), group);
}

function getPlayerIdentityAliases(value) {
  const name = String(value || "").trim();
  if (!name) return [];
  return [...new Set([name, ...(groupsByName.get(normalizedNameKey(name)) || [])])];
}

function getPlayerIdentityKey(value) {
  const group = groupsByName.get(normalizedNameKey(value));
  return normalizedNameKey(group ? group[0] : value);
}

module.exports = { getPlayerIdentityAliases, getPlayerIdentityKey };
