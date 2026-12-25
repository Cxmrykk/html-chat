/**
 * Prism without grammars, installed as the global the grammar files register
 * themselves on. A module of its own so that it runs before they do, in the
 * page and in a worker alike.
 */
import './prism-manual.js';
import Prism from 'prismjs';

globalThis.Prism = Prism;

export { Prism };
