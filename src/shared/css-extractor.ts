/**
 * State-machine CSS declaration & @keyframes scanner.
 * Only extracts `--custom-property: value` inside `{ ... }` declaration blocks
 * immediately following `{` or `;`, preventing BEM selectors like `.btn--primary:hover`
 * from ever being misidentified as CSS custom properties.
 */
export interface ExtractedCssMetadata {
  customProperties: Record<string, string>;
  keyframes: string[];
  ruleCount: number;
}

const VALID_CSS_VAR_NAME_RE = /^--[A-Za-z_][A-Za-z0-9_-]*$/;

export function isValidCssCustomPropertyValue(val: string): boolean {
  const trimmed = val.trim();
  if (!trimmed || trimmed.length > 2048) return false;
  // Disallow raw braces, semicolons, or newlines that would break `:root { ... }`
  if (/[{};\r\n]/.test(trimmed)) return false;

  let parenDepth = 0;
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (!inDouble && ch === "'" && trimmed[i - 1] !== '\\') {
      inSingle = !inSingle;
    } else if (!inSingle && ch === '"' && trimmed[i - 1] !== '\\') {
      inDouble = !inDouble;
    } else if (!inSingle && !inDouble) {
      if (ch === '(') parenDepth++;
      else if (ch === ')') {
        parenDepth--;
        if (parenDepth < 0) return false;
      }
    }
  }
  return !inSingle && !inDouble && parenDepth === 0;
}

export function extractCssMetadataSafe(cssText: string): ExtractedCssMetadata {
  const customProperties: Record<string, string> = {};
  const keyframes: string[] = [];
  let ruleCount = 0;

  let braceDepth = 0;
  let inSingle = false;
  let inDouble = false;
  let inComment = false;
  let atDeclarationStart = false;
  let i = 0;
  const len = cssText.length;

  while (i < len) {
    const ch = cssText[i];
    const next = cssText[i + 1];

    if (inComment) {
      if (ch === '*' && next === '/') {
        inComment = false;
        i += 2;
        continue;
      }
      i++;
      continue;
    }

    if (!inSingle && !inDouble && ch === '/' && next === '*') {
      inComment = true;
      i += 2;
      continue;
    }

    if (!inDouble && ch === "'" && cssText[i - 1] !== '\\') {
      inSingle = !inSingle;
      atDeclarationStart = false;
      i++;
      continue;
    }

    if (!inSingle && ch === '"' && cssText[i - 1] !== '\\') {
      inDouble = !inDouble;
      atDeclarationStart = false;
      i++;
      continue;
    }

    if (inSingle || inDouble) {
      i++;
      continue;
    }

    // Detect @keyframes / @-webkit-keyframes at top-level or inside @media/@layer
    if (
      ch === '@' &&
      (cssText.startsWith('@keyframes', i) ||
        cssText.startsWith('@-webkit-keyframes', i))
    ) {
      const openBrace = cssText.indexOf('{', i);
      if (openBrace !== -1) {
        let kfDepth = 1;
        let pos = openBrace + 1;
        let kfSingle = false;
        let kfDouble = false;
        while (pos < len && kfDepth > 0) {
          const kc = cssText[pos];
          if (!kfDouble && kc === "'" && cssText[pos - 1] !== '\\') {
            kfSingle = !kfSingle;
          } else if (!kfSingle && kc === '"' && cssText[pos - 1] !== '\\') {
            kfDouble = !kfDouble;
          } else if (!kfSingle && !kfDouble) {
            if (kc === '{') kfDepth++;
            else if (kc === '}') kfDepth--;
          }
          pos++;
        }
        if (kfDepth === 0) {
          keyframes.push(cssText.slice(i, pos));
          ruleCount++;
          i = pos;
          atDeclarationStart = false;
          continue;
        }
      }
    }

    if (ch === '{') {
      braceDepth++;
      ruleCount++;
      atDeclarationStart = true;
      i++;
      continue;
    }

    if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      atDeclarationStart = false;
      i++;
      continue;
    }

    if (ch === ';') {
      atDeclarationStart = braceDepth > 0;
      i++;
      continue;
    }

    if (/\s/.test(ch)) {
      i++;
      continue;
    }

    // Check for `--var-name: value` strictly at the start of a declaration inside braces
    if (braceDepth > 0 && atDeclarationStart && ch === '-' && next === '-') {
      let nameEnd = i + 2;
      while (nameEnd < len && /[A-Za-z0-9_-]/.test(cssText[nameEnd])) {
        nameEnd++;
      }
      const varName = cssText.slice(i, nameEnd);
      let colonIdx = nameEnd;
      while (colonIdx < len && /\s/.test(cssText[colonIdx])) {
        colonIdx++;
      }
      if (
        VALID_CSS_VAR_NAME_RE.test(varName) &&
        cssText[colonIdx] === ':'
      ) {
        let valPos = colonIdx + 1;
        let valSingle = false;
        let valDouble = false;
        let valParen = 0;
        while (valPos < len) {
          const vc = cssText[valPos];
          if (!valDouble && vc === "'" && cssText[valPos - 1] !== '\\') {
            valSingle = !valSingle;
          } else if (!valSingle && vc === '"' && cssText[valPos - 1] !== '\\') {
            valDouble = !valDouble;
          } else if (!valSingle && !valDouble) {
            if (vc === '(') valParen++;
            else if (vc === ')') valParen = Math.max(0, valParen - 1);
            else if ((vc === ';' || vc === '}' || vc === '{') && valParen === 0) {
              break;
            }
          }
          valPos++;
        }
        const rawVal = cssText
          .slice(colonIdx + 1, valPos)
          .replace(/\s*!important\s*$/i, '')
          .trim();
        if (isValidCssCustomPropertyValue(rawVal)) {
          customProperties[varName] = rawVal;
        }
        i = valPos;
        atDeclarationStart = false;
        continue;
      }
    }

    atDeclarationStart = false;
    i++;
  }

  return { customProperties, keyframes, ruleCount };
}
