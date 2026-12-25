/**
 * Stylesheets of the bundled libraries. Kept apart from the libraries, which
 * also load inside a worker, where a stylesheet means nothing.
 *
 * Drop the KaTeX import (and switch MATH_OUTPUT to 'mathml' in
 * workers/typeset-core.js) to remove roughly 1-2 MB of base64-inlined fonts
 * from the built file.
 */
import 'katex/dist/katex.min.css';
import 'prismjs/themes/prism.min.css';
