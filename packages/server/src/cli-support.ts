// What `illume check` needs, kept apart from the server so the CLI can check without starting anything.
import { initTreeSitter } from '@illuminate/facts';

export { check, parseMap } from '@illuminate/core';

/** Facts for every language but TS/JS need the tree-sitter runtime. Loading it is cheap and happens once. */
export const initTreeSitterForChecks = () => initTreeSitter();
