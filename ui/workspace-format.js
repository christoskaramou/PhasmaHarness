var HarnessWorkspaceFormat = (() => {
  'use strict';

  const SPECIAL_BASENAMES = Object.freeze({
    dockerfile: { language: 'shell', category: 'shell', label: 'Docker' },
    makefile: { language: 'shell', category: 'shell', label: 'Makefile' },
    'cmakelists.txt': { language: 'ini', category: 'data', label: 'CMake' },
  });

  const EXT_MAP = Object.freeze({
    '.js': { language: 'js', category: 'code', label: 'JavaScript' },
    '.cjs': { language: 'js', category: 'code', label: 'JavaScript' },
    '.mjs': { language: 'js', category: 'code', label: 'JavaScript' },
    '.jsx': { language: 'js', category: 'code', label: 'JavaScript' },
    '.ts': { language: 'ts', category: 'code', label: 'TypeScript' },
    '.cts': { language: 'ts', category: 'code', label: 'TypeScript' },
    '.mts': { language: 'ts', category: 'code', label: 'TypeScript' },
    '.tsx': { language: 'ts', category: 'code', label: 'TypeScript' },
    '.c': { language: 'c', category: 'code', label: 'C' },
    '.h': { language: 'c', category: 'code', label: 'C' },
    '.cc': { language: 'cpp', category: 'code', label: 'C++' },
    '.cpp': { language: 'cpp', category: 'code', label: 'C++' },
    '.cxx': { language: 'cpp', category: 'code', label: 'C++' },
    '.hh': { language: 'cpp', category: 'code', label: 'C++' },
    '.hpp': { language: 'cpp', category: 'code', label: 'C++' },
    '.hxx': { language: 'cpp', category: 'code', label: 'C++' },
    '.inl': { language: 'cpp', category: 'code', label: 'C++' },
    '.cs': { language: 'csharp', category: 'code', label: 'C#' },
    '.java': { language: 'java', category: 'code', label: 'Java' },
    '.rs': { language: 'rust', category: 'code', label: 'Rust' },
    '.go': { language: 'go', category: 'code', label: 'Go' },
    '.py': { language: 'python', category: 'code', label: 'Python' },
    '.pyw': { language: 'python', category: 'code', label: 'Python' },
    '.pyi': { language: 'python', category: 'code', label: 'Python' },
    '.lua': { language: 'lua', category: 'code', label: 'Lua' },
    '.glsl': { language: 'shader', category: 'code', label: 'Shader' },
    '.hlsl': { language: 'shader', category: 'code', label: 'Shader' },
    '.wgsl': { language: 'shader', category: 'code', label: 'Shader' },
    '.vert': { language: 'shader', category: 'code', label: 'Shader' },
    '.frag': { language: 'shader', category: 'code', label: 'Shader' },
    '.comp': { language: 'shader', category: 'code', label: 'Shader' },
    '.shader': { language: 'shader', category: 'code', label: 'Shader' },
    '.sql': { language: 'sql', category: 'code', label: 'SQL' },
    '.html': { language: 'html', category: 'web', label: 'HTML' },
    '.htm': { language: 'html', category: 'web', label: 'HTML' },
    '.xml': { language: 'html', category: 'web', label: 'XML' },
    '.xaml': { language: 'html', category: 'web', label: 'XML' },
    '.svg': { language: 'html', category: 'web', label: 'SVG' },
    '.css': { language: 'css', category: 'style', label: 'CSS' },
    '.scss': { language: 'css', category: 'style', label: 'CSS' },
    '.less': { language: 'css', category: 'style', label: 'CSS' },
    '.json': { language: 'json', category: 'data', label: 'JSON' },
    '.jsonc': { language: 'json', category: 'data', label: 'JSON' },
    '.webmanifest': { language: 'json', category: 'data', label: 'JSON' },
    '.yml': { language: 'yaml', category: 'data', label: 'YAML' },
    '.yaml': { language: 'yaml', category: 'data', label: 'YAML' },
    '.toml': { language: 'ini', category: 'data', label: 'Config' },
    '.ini': { language: 'ini', category: 'data', label: 'Config' },
    '.cfg': { language: 'ini', category: 'data', label: 'Config' },
    '.conf': { language: 'ini', category: 'data', label: 'Config' },
    '.env': { language: 'ini', category: 'data', label: 'Config' },
    '.gitignore': { language: 'ini', category: 'data', label: 'Config' },
    '.editorconfig': { language: 'ini', category: 'data', label: 'Config' },
    '.npmrc': { language: 'ini', category: 'data', label: 'Config' },
    '.md': { language: 'markdown', category: 'doc', label: 'Markdown' },
    '.mdx': { language: 'markdown', category: 'doc', label: 'Markdown' },
    '.markdown': { language: 'markdown', category: 'doc', label: 'Markdown' },
    '.txt': { language: 'plain', category: 'doc', label: 'Text' },
    '.log': { language: 'plain', category: 'doc', label: 'Text' },
    '.rst': { language: 'plain', category: 'doc', label: 'Text' },
    '.sh': { language: 'shell', category: 'shell', label: 'Shell' },
    '.bash': { language: 'shell', category: 'shell', label: 'Shell' },
    '.zsh': { language: 'shell', category: 'shell', label: 'Shell' },
    '.ps1': { language: 'shell', category: 'shell', label: 'Shell' },
    '.psm1': { language: 'shell', category: 'shell', label: 'Shell' },
    '.bat': { language: 'shell', category: 'shell', label: 'Shell' },
    '.cmd': { language: 'shell', category: 'shell', label: 'Shell' },
    '.png': { language: 'plain', category: 'image', label: 'Image' },
    '.jpg': { language: 'plain', category: 'image', label: 'Image' },
    '.jpeg': { language: 'plain', category: 'image', label: 'Image' },
    '.gif': { language: 'plain', category: 'image', label: 'Image' },
    '.webp': { language: 'plain', category: 'image', label: 'Image' },
    '.avif': { language: 'plain', category: 'image', label: 'Image' },
    '.bmp': { language: 'plain', category: 'image', label: 'Image' },
    '.ico': { language: 'plain', category: 'image', label: 'Image' },
  });

  const DEFAULT_FILE_TYPE = Object.freeze({ language: 'plain', category: 'file', label: 'Plain text' });

  function splitPath(relativePath) {
    const normalized = String(relativePath || '').replace(/\\/g, '/').replace(/\/+$/, '');
    if (!normalized) return { dir: '', name: '' };
    const slash = normalized.lastIndexOf('/');
    if (slash < 0) return { dir: '', name: normalized };
    return { dir: normalized.slice(0, slash), name: normalized.slice(slash + 1) };
  }

  function detectFileType(relativePath) {
    const { name } = splitPath(relativePath);
    if (!name) return { ...DEFAULT_FILE_TYPE };
    const lower = name.toLowerCase();
    if (SPECIAL_BASENAMES[lower]) return { ...SPECIAL_BASENAMES[lower] };
    if (lower.startsWith('.env.')) return { language: 'ini', category: 'data', label: 'Config' };
    const dot = lower.lastIndexOf('.');
    if (dot >= 0) {
      const ext = lower.slice(dot);
      if (EXT_MAP[ext]) return { ...EXT_MAP[ext] };
    }
    return { ...DEFAULT_FILE_TYPE };
  }

  // --- Syntax tokenizer helpers ---

  function pushToken(tokens, type, text) {
    if (!text) return;
    if (tokens.length > 0 && tokens[tokens.length - 1].type === type) {
      tokens[tokens.length - 1].text += text;
    } else {
      tokens.push({ type, text });
    }
  }

  function isIdentStart(ch, allowDollar) {
    const c = ch.charCodeAt(0);
    return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || (allowDollar && c === 36);
  }

  function isIdentChar(ch, allowDollar) {
    const c = ch.charCodeAt(0);
    return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95 || (allowDollar && c === 36);
  }

  function isDigit(ch) {
    const c = ch.charCodeAt(0);
    return c >= 48 && c <= 57;
  }

  function isHexDigit(ch) {
    const c = ch.charCodeAt(0);
    return (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
  }

  function isPascalCase(word) {
    if (word.length < 2) return false;
    const first = word.charCodeAt(0);
    if (first < 65 || first > 90) return false;
    for (let i = 1; i < word.length; i++) {
      const c = word.charCodeAt(i);
      if (c >= 97 && c <= 122) return true;
    }
    return false;
  }

  function scanNumber(line, start) {
    const len = line.length;
    let i = start;
    if (line[i] === '0' && i + 1 < len) {
      const next = line[i + 1];
      if (next === 'x' || next === 'X') {
        i += 2;
        while (i < len && (isHexDigit(line[i]) || line[i] === '_')) i++;
        while (i < len && isIdentChar(line[i], false)) i++;
        return i;
      }
      if (next === 'b' || next === 'B') {
        i += 2;
        while (i < len && (line[i] === '0' || line[i] === '1' || line[i] === '_')) i++;
        while (i < len && isIdentChar(line[i], false)) i++;
        return i;
      }
      if (next === 'o' || next === 'O') {
        i += 2;
        while (i < len && ((line[i] >= '0' && line[i] <= '7') || line[i] === '_')) i++;
        while (i < len && isIdentChar(line[i], false)) i++;
        return i;
      }
    }
    while (i < len && (isDigit(line[i]) || line[i] === '_')) i++;
    if (i < len && line[i] === '.' && i + 1 < len && isDigit(line[i + 1])) {
      i++;
      while (i < len && (isDigit(line[i]) || line[i] === '_')) i++;
    }
    if (i < len && (line[i] === 'e' || line[i] === 'E')) {
      let j = i + 1;
      if (j < len && (line[j] === '+' || line[j] === '-')) j++;
      if (j < len && isDigit(line[j])) {
        i = j + 1;
        while (i < len && (isDigit(line[i]) || line[i] === '_')) i++;
      }
    }
    while (i < len && isIdentChar(line[i], false)) i++;
    return i;
  }

  function scanQuoted(line, start, quote, allowEscape) {
    let i = start + 1;
    const len = line.length;
    while (i < len) {
      const ch = line[i];
      if (allowEscape && ch === '\\') {
        i += Math.min(2, len - i);
        continue;
      }
      if (ch === quote) return i + 1;
      i++;
    }
    return len;
  }

  function wordSet(str) {
    return new Set(str.split(' '));
  }

  const CLIKE_CONFIGS = {
    js: {
      allowDollar: true,
      backtick: 'escape',
      decorator: true,
      keywords: wordSet('async await break case catch class const continue debugger default delete do else export extends finally for from function if import in instanceof let new of return static super switch this throw try typeof var void while with yield true false null undefined as get set'),
      types: wordSet('Array Boolean Date Error Function Map Number Object Promise RegExp Set String Symbol BigInt Int8Array Uint8Array Int16Array Uint16Array Int32Array Uint32Array Float32Array Float64Array WeakMap WeakSet NaN Infinity'),
    },
    ts: {
      allowDollar: true,
      backtick: 'escape',
      decorator: true,
      keywords: wordSet('abstract as asserts async await break case catch class const continue debugger declare default delete do else enum export extends finally for from function get if implements import in infer instanceof interface is keyof let module namespace new of override private protected public readonly return satisfies set static super switch this throw try type typeof var while with yield true false null undefined'),
      types: wordSet('any boolean bigint never number object string symbol unknown void Array Boolean Date Error Function Map Number Object Promise RegExp Set String Symbol Record Partial Required Readonly Pick Omit Exclude Extract ReturnType Parameters NaN Infinity'),
    },
    c: {
      preprocessor: true,
      keywords: wordSet('auto break case const continue default do else enum extern for goto if inline register restrict return sizeof static struct switch typedef union volatile while _Alignas _Alignof _Atomic _Generic _Noreturn _Static_assert _Thread_local true false NULL'),
      types: wordSet('void char short int long float double signed unsigned bool _Bool size_t ssize_t ptrdiff_t int8_t int16_t int32_t int64_t uint8_t uint16_t uint32_t uint64_t uintptr_t intptr_t FILE'),
    },
    cpp: {
      preprocessor: true,
      keywords: wordSet('alignas alignof and and_eq asm auto bitand bitor break case catch class compl concept const consteval constexpr constinit const_cast continue co_await co_return co_yield decltype default delete do dynamic_cast else enum explicit export extern false final for friend goto if inline mutable namespace new noexcept not not_eq nullptr operator or or_eq override private protected public register reinterpret_cast requires return sizeof static static_assert static_cast struct switch template this thread_local throw true try typedef typeid typename union using virtual volatile while xor xor_eq'),
      types: wordSet('void bool char wchar_t char8_t char16_t char32_t short int long float double signed unsigned size_t ssize_t ptrdiff_t int8_t int16_t int32_t int64_t uint8_t uint16_t uint32_t uint64_t string string_view vector map unordered_map set unordered_set array span optional variant unique_ptr shared_ptr weak_ptr pair tuple'),
    },
    csharp: {
      preprocessor: true,
      decorator: true,
      keywords: wordSet('abstract as async await base break case catch checked class const continue default delegate do else enum event explicit extern false finally fixed for foreach goto if implicit in interface internal is lock namespace new null operator out override params private protected public readonly ref record return sealed sizeof stackalloc static struct switch this throw true try typeof unchecked unsafe using virtual volatile while yield var get set init where partial'),
      types: wordSet('void bool byte sbyte char decimal double float int uint nint nuint long ulong short ushort object string dynamic Task List Dictionary HashSet IEnumerable Span ReadOnlySpan Memory'),
    },
    java: {
      decorator: true,
      keywords: wordSet('abstract assert break case catch class const continue default do else enum extends final finally for goto if implements import instanceof interface native new null package private protected public return static strictfp super switch synchronized this throw throws transient true false try var volatile while yield record sealed permits non-sealed'),
      types: wordSet('void boolean byte char short int long float double String Object Integer Long Double Float Boolean Character List Map Set Optional Stream Collection'),
    },
    rust: {
      rustAttr: true,
      rustLifetime: true,
      keywords: wordSet('as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while yield'),
      types: wordSet('bool char str i8 i16 i32 i64 i128 isize u8 u16 u32 u64 u128 usize f32 f64 String Vec Option Result Box Rc Arc HashMap HashSet BTreeMap BTreeSet Pin Future'),
    },
    go: {
      backtick: 'raw',
      keywords: wordSet('break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var true false nil iota'),
      types: wordSet('any bool byte comparable complex64 complex128 error float32 float64 int int8 int16 int32 int64 rune string uint uint8 uint16 uint32 uint64 uintptr'),
    },
    shader: {
      preprocessor: true,
      keywords: wordSet('attribute break case centroid const continue default discard do else export flat for highp if in inout invariant layout lowp mediump noperspective out patch precision return sample smooth static struct subroutine switch uniform varying volatile while true false cbuffer tbuffer register packoffset fn let var loop workgroup private storage function'),
      types: wordSet('void bool int uint float double half fixed vec2 vec3 vec4 bvec2 bvec3 bvec4 ivec2 ivec3 ivec4 uvec2 uvec3 uvec4 dvec2 dvec3 dvec4 mat2 mat3 mat4 mat2x2 mat2x3 mat2x4 mat3x2 mat3x3 mat3x4 mat4x2 mat4x3 mat4x4 float2 float3 float4 float2x2 float3x3 float4x4 int2 int3 int4 uint2 uint3 uint4 sampler sampler1D sampler2D sampler3D samplerCube sampler2DShadow texture2D textureCube Texture2D SamplerState f32 i32 u32'),
    },
  };

  function isRustCharLiteral(line, start) {
    const len = line.length;
    if (start + 2 >= len) return -1;
    if (line[start + 1] === '\\') {
      let i = start + 2;
      if (i >= len) return -1;
      if (line[i] === 'u' && line[i + 1] === '{') {
        i += 2;
        while (i < len && (isHexDigit(line[i]) || line[i] === '_')) i++;
        if (line[i] === '}' && line[i + 1] === '\'') return i + 2;
        return -1;
      }
      if (line[i] === 'x' && i + 3 < len && line[i + 3] === '\'') return i + 4;
      if (i + 1 < len && line[i + 1] === '\'') return i + 2;
      return -1;
    }
    if (line[start + 1] !== '\'' && line[start + 2] === '\'') return start + 3;
    return -1;
  }

  function tokenizeCLike(rawLines, lang) {
    const cfg = CLIKE_CONFIGS[lang];
    const allowDollar = Boolean(cfg.allowDollar);
    let inBlockComment = false;
    let inBacktick = false;

    return rawLines.map((line, lineIdx) => {
      const tokens = [];
      const len = line.length;
      let i = 0;

      if (lineIdx === 0 && line.startsWith('#!')) {
        pushToken(tokens, 'meta', line);
        return tokens;
      }

      while (i < len) {
        if (inBlockComment) {
          const end = line.indexOf('*/', i);
          if (end < 0) {
            pushToken(tokens, 'comment', line.slice(i));
            break;
          }
          pushToken(tokens, 'comment', line.slice(i, end + 2));
          i = end + 2;
          inBlockComment = false;
          continue;
        }

        if (inBacktick) {
          const start = i;
          while (i < len) {
            if (cfg.backtick === 'escape' && line[i] === '\\') {
              i += Math.min(2, len - i);
              continue;
            }
            if (line[i] === '`') {
              i++;
              inBacktick = false;
              break;
            }
            i++;
          }
          pushToken(tokens, 'string', line.slice(start, i));
          continue;
        }

        const ch = line[i];

        if (ch === '/' && i + 1 < len) {
          if (line[i + 1] === '/') {
            pushToken(tokens, 'comment', line.slice(i));
            break;
          }
          if (line[i + 1] === '*') {
            const end = line.indexOf('*/', i + 2);
            if (end < 0) {
              pushToken(tokens, 'comment', line.slice(i));
              inBlockComment = true;
              break;
            }
            pushToken(tokens, 'comment', line.slice(i, end + 2));
            i = end + 2;
            continue;
          }
        }

        if (cfg.preprocessor && ch === '#' && line.slice(0, i).trim() === '') {
          let j = i + 1;
          while (j < len && (line[j] === ' ' || line[j] === '\t')) j++;
          while (j < len && isIdentChar(line[j], false)) j++;
          pushToken(tokens, 'meta', line.slice(i, j));
          i = j;
          continue;
        }

        if (cfg.rustAttr && ch === '#' && (line[i + 1] === '[' || (line[i + 1] === '!' && line[i + 2] === '['))) {
          const close = line.indexOf(']', i);
          if (close >= 0) {
            pushToken(tokens, 'meta', line.slice(i, close + 1));
            i = close + 1;
            continue;
          }
        }

        if (cfg.decorator && ch === '@' && i + 1 < len && isIdentStart(line[i + 1], false)) {
          let j = i + 2;
          while (j < len && (isIdentChar(line[j], false) || line[j] === '.')) j++;
          pushToken(tokens, 'meta', line.slice(i, j));
          i = j;
          continue;
        }

        if (ch === '"') {
          const end = scanQuoted(line, i, '"', true);
          pushToken(tokens, 'string', line.slice(i, end));
          i = end;
          continue;
        }

        if (ch === '\'') {
          if (cfg.rustLifetime) {
            const charEnd = isRustCharLiteral(line, i);
            if (charEnd > 0) {
              pushToken(tokens, 'string', line.slice(i, charEnd));
              i = charEnd;
              continue;
            }
            if (i + 1 < len && isIdentStart(line[i + 1], false)) {
              let j = i + 2;
              while (j < len && isIdentChar(line[j], false)) j++;
              pushToken(tokens, 'meta', line.slice(i, j));
              i = j;
              continue;
            }
          } else {
            const end = scanQuoted(line, i, '\'', true);
            pushToken(tokens, 'string', line.slice(i, end));
            i = end;
            continue;
          }
        }

        if (ch === '`' && cfg.backtick) {
          const start = i;
          i++;
          inBacktick = true;
          while (i < len) {
            if (cfg.backtick === 'escape' && line[i] === '\\') {
              i += Math.min(2, len - i);
              continue;
            }
            if (line[i] === '`') {
              i++;
              inBacktick = false;
              break;
            }
            i++;
          }
          pushToken(tokens, 'string', line.slice(start, i));
          continue;
        }

        if (isDigit(ch) || (ch === '.' && i + 1 < len && isDigit(line[i + 1]))) {
          const end = scanNumber(line, i);
          pushToken(tokens, 'number', line.slice(i, end));
          i = end;
          continue;
        }

        if (isIdentStart(ch, allowDollar)) {
          let j = i + 1;
          while (j < len && isIdentChar(line[j], allowDollar)) j++;
          const word = line.slice(i, j);
          let type = 'plain';
          if (cfg.keywords.has(word)) type = 'keyword';
          else if (cfg.types.has(word) || isPascalCase(word)) type = 'type';
          pushToken(tokens, type, word);
          i = j;
          continue;
        }

        if ('+-*/%=!<>&|^~?:'.includes(ch)) {
          pushToken(tokens, 'operator', ch);
          i++;
          continue;
        }

        pushToken(tokens, 'plain', ch);
        i++;
      }

      return tokens;
    });
  }

  const PYTHON_KEYWORDS = wordSet('False None True and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield match case');
  const PYTHON_TYPES = wordSet('int float str bool list dict set tuple bytes bytearray complex object type range slice frozenset memoryview Any Optional Union List Dict Set Tuple Callable Sequence Mapping Iterable Iterator');

  function tokenizePython(rawLines) {
    let tripleQuote = null;
    return rawLines.map(line => {
      const tokens = [];
      const len = line.length;
      let i = 0;

      while (i < len) {
        if (tripleQuote) {
          const start = i;
          while (i < len) {
            if (line[i] === '\\') {
              i += Math.min(2, len - i);
              continue;
            }
            if (line.startsWith(tripleQuote, i)) {
              i += 3;
              tripleQuote = null;
              break;
            }
            i++;
          }
          pushToken(tokens, 'string', line.slice(start, i));
          continue;
        }

        const ch = line[i];

        if (ch === '#') {
          pushToken(tokens, 'comment', line.slice(i));
          break;
        }

        if (ch === '@' && line.slice(0, i).trim() === '') {
          let j = i + 1;
          while (j < len && (isIdentChar(line[j], false) || line[j] === '.')) j++;
          pushToken(tokens, 'meta', line.slice(i, j));
          i = j;
          continue;
        }

        // String literal with optional prefix (r, b, f, u, rb, fr, etc.)
        if (ch === '"' || ch === '\'') {
          const q3 = ch + ch + ch;
          if (line.startsWith(q3, i)) {
            const start = i;
            i += 3;
            tripleQuote = q3;
            while (i < len) {
              if (line[i] === '\\') {
                i += Math.min(2, len - i);
                continue;
              }
              if (line.startsWith(tripleQuote, i)) {
                i += 3;
                tripleQuote = null;
                break;
              }
              i++;
            }
            pushToken(tokens, 'string', line.slice(start, i));
            continue;
          }
          const end = scanQuoted(line, i, ch, true);
          pushToken(tokens, 'string', line.slice(i, end));
          i = end;
          continue;
        }

        if ('rRbBfFuU'.includes(ch)) {
          let pEnd = i + 1;
          if (pEnd < len && 'rRbBfFuU'.includes(line[pEnd]) && line[pEnd].toLowerCase() !== ch.toLowerCase()) {
            pEnd++;
          }
          if (pEnd < len && (line[pEnd] === '"' || line[pEnd] === '\'')) {
            const q = line[pEnd];
            const q3 = q + q + q;
            if (line.startsWith(q3, pEnd)) {
              const start = i;
              i = pEnd + 3;
              tripleQuote = q3;
              while (i < len) {
                if (line[i] === '\\') {
                  i += Math.min(2, len - i);
                  continue;
                }
                if (line.startsWith(tripleQuote, i)) {
                  i += 3;
                  tripleQuote = null;
                  break;
                }
                i++;
              }
              pushToken(tokens, 'string', line.slice(start, i));
              continue;
            }
            const end = scanQuoted(line, pEnd, q, true);
            pushToken(tokens, 'string', line.slice(i, end));
            i = end;
            continue;
          }
        }

        if (isDigit(ch) || (ch === '.' && i + 1 < len && isDigit(line[i + 1]))) {
          const end = scanNumber(line, i);
          pushToken(tokens, 'number', line.slice(i, end));
          i = end;
          continue;
        }

        if (isIdentStart(ch, false)) {
          let j = i + 1;
          while (j < len && isIdentChar(line[j], false)) j++;
          const word = line.slice(i, j);
          let type = 'plain';
          if (PYTHON_KEYWORDS.has(word)) type = 'keyword';
          else if (PYTHON_TYPES.has(word) || isPascalCase(word)) type = 'type';
          pushToken(tokens, type, word);
          i = j;
          continue;
        }

        if ('+-*/%=!<>&|^~:@'.includes(ch)) {
          pushToken(tokens, 'operator', ch);
          i++;
          continue;
        }

        pushToken(tokens, 'plain', ch);
        i++;
      }

      return tokens;
    });
  }

  const LUA_KEYWORDS = wordSet('local function end if then else elseif for in do while repeat until return and or not break goto nil true false');

  function matchLuaLongBracket(line, start) {
    if (line[start] !== '[') return -1;
    let j = start + 1;
    while (j < line.length && line[j] === '=') j++;
    if (j < line.length && line[j] === '[') return j - start - 1;
    return -1;
  }

  function tokenizeLua(rawLines) {
    let longBlock = null; // { type: 'comment' | 'string', close: string }
    return rawLines.map(line => {
      const tokens = [];
      const len = line.length;
      let i = 0;

      while (i < len) {
        if (longBlock) {
          const end = line.indexOf(longBlock.close, i);
          if (end < 0) {
            pushToken(tokens, longBlock.type, line.slice(i));
            break;
          }
          pushToken(tokens, longBlock.type, line.slice(i, end + longBlock.close.length));
          i = end + longBlock.close.length;
          longBlock = null;
          continue;
        }

        const ch = line[i];

        if (ch === '-' && line[i + 1] === '-') {
          const eqCount = matchLuaLongBracket(line, i + 2);
          if (eqCount >= 0) {
            const close = ']' + '='.repeat(eqCount) + ']';
            const openLen = 2 + eqCount + 2;
            const end = line.indexOf(close, i + openLen);
            if (end < 0) {
              pushToken(tokens, 'comment', line.slice(i));
              longBlock = { type: 'comment', close };
              break;
            }
            pushToken(tokens, 'comment', line.slice(i, end + close.length));
            i = end + close.length;
            continue;
          }
          pushToken(tokens, 'comment', line.slice(i));
          break;
        }

        if (ch === '[') {
          const eqCount = matchLuaLongBracket(line, i);
          if (eqCount >= 0) {
            const close = ']' + '='.repeat(eqCount) + ']';
            const openLen = eqCount + 2;
            const end = line.indexOf(close, i + openLen);
            if (end < 0) {
              pushToken(tokens, 'string', line.slice(i));
              longBlock = { type: 'string', close };
              break;
            }
            pushToken(tokens, 'string', line.slice(i, end + close.length));
            i = end + close.length;
            continue;
          }
        }

        if (ch === '"' || ch === '\'') {
          const end = scanQuoted(line, i, ch, true);
          pushToken(tokens, 'string', line.slice(i, end));
          i = end;
          continue;
        }

        if (isDigit(ch) || (ch === '.' && i + 1 < len && isDigit(line[i + 1]))) {
          const end = scanNumber(line, i);
          pushToken(tokens, 'number', line.slice(i, end));
          i = end;
          continue;
        }

        if (isIdentStart(ch, false)) {
          let j = i + 1;
          while (j < len && isIdentChar(line[j], false)) j++;
          const word = line.slice(i, j);
          pushToken(tokens, LUA_KEYWORDS.has(word) ? 'keyword' : 'plain', word);
          i = j;
          continue;
        }

        if ('+-*/%^#=~<>:&|'.includes(ch)) {
          pushToken(tokens, 'operator', ch);
          i++;
          continue;
        }

        pushToken(tokens, 'plain', ch);
        i++;
      }

      return tokens;
    });
  }

  function tokenizeJson(rawLines) {
    let inBlockComment = false;
    return rawLines.map(line => {
      const tokens = [];
      const len = line.length;
      let i = 0;

      while (i < len) {
        if (inBlockComment) {
          const end = line.indexOf('*/', i);
          if (end < 0) {
            pushToken(tokens, 'comment', line.slice(i));
            break;
          }
          pushToken(tokens, 'comment', line.slice(i, end + 2));
          i = end + 2;
          inBlockComment = false;
          continue;
        }

        const ch = line[i];

        if (ch === '/' && i + 1 < len) {
          if (line[i + 1] === '/') {
            pushToken(tokens, 'comment', line.slice(i));
            break;
          }
          if (line[i + 1] === '*') {
            const end = line.indexOf('*/', i + 2);
            if (end < 0) {
              pushToken(tokens, 'comment', line.slice(i));
              inBlockComment = true;
              break;
            }
            pushToken(tokens, 'comment', line.slice(i, end + 2));
            i = end + 2;
            continue;
          }
        }

        if (ch === '"') {
          const end = scanQuoted(line, i, '"', true);
          let k = end;
          while (k < len && (line[k] === ' ' || line[k] === '\t')) k++;
          const type = k < len && line[k] === ':' ? 'property' : 'string';
          pushToken(tokens, type, line.slice(i, end));
          i = end;
          continue;
        }

        if ((ch === '-' && i + 1 < len && isDigit(line[i + 1])) || isDigit(ch)) {
          const end = scanNumber(line, ch === '-' ? i + 1 : i);
          pushToken(tokens, 'number', line.slice(i, end));
          i = end;
          continue;
        }

        if (isIdentStart(ch, false)) {
          let j = i + 1;
          while (j < len && isIdentChar(line[j], false)) j++;
          const word = line.slice(i, j);
          const type = word === 'true' || word === 'false' || word === 'null' ? 'keyword' : 'plain';
          pushToken(tokens, type, word);
          i = j;
          continue;
        }

        pushToken(tokens, 'plain', ch);
        i++;
      }

      return tokens;
    });
  }

  function tokenizeCss(rawLines) {
    let inBlockComment = false;
    let braceDepth = 0;
    let parenDepth = 0;

    return rawLines.map(line => {
      const tokens = [];
      const len = line.length;
      let i = 0;

      while (i < len) {
        if (inBlockComment) {
          const end = line.indexOf('*/', i);
          if (end < 0) {
            pushToken(tokens, 'comment', line.slice(i));
            break;
          }
          pushToken(tokens, 'comment', line.slice(i, end + 2));
          i = end + 2;
          inBlockComment = false;
          continue;
        }

        const ch = line[i];

        if (ch === '/' && i + 1 < len) {
          if (line[i + 1] === '*') {
            const end = line.indexOf('*/', i + 2);
            if (end < 0) {
              pushToken(tokens, 'comment', line.slice(i));
              inBlockComment = true;
              break;
            }
            pushToken(tokens, 'comment', line.slice(i, end + 2));
            i = end + 2;
            continue;
          }
          if (line[i + 1] === '/') {
            pushToken(tokens, 'comment', line.slice(i));
            break;
          }
        }

        if (ch === '"' || ch === '\'') {
          const end = scanQuoted(line, i, ch, true);
          pushToken(tokens, 'string', line.slice(i, end));
          i = end;
          continue;
        }

        if (ch === '@' && i + 1 < len && (isIdentStart(line[i + 1], false) || line[i + 1] === '-')) {
          let j = i + 1;
          while (j < len && (isIdentChar(line[j], false) || line[j] === '-')) j++;
          pushToken(tokens, 'meta', line.slice(i, j));
          i = j;
          continue;
        }

        if (ch === '!' && line.slice(i, i + 10).toLowerCase() === '!important' && (i + 10 >= len || !isIdentChar(line[i + 10], false))) {
          pushToken(tokens, 'keyword', line.slice(i, i + 10));
          i += 10;
          continue;
        }

        if (ch === '#') {
          let j = i + 1;
          while (j < len && isHexDigit(line[j])) j++;
          const hexLen = j - (i + 1);
          const nextIsIdent = j < len && (isIdentChar(line[j], false) || line[j] === '-');
          const inValue = braceDepth > 0 || (i > 0 && line.slice(0, i).includes(':'));
          if ((hexLen === 3 || hexLen === 4 || hexLen === 6 || hexLen === 8) && !nextIsIdent && inValue) {
            pushToken(tokens, 'number', line.slice(i, j));
            i = j;
            continue;
          }
          while (j < len && (isIdentChar(line[j], false) || line[j] === '-')) j++;
          if (j > i + 1) {
            pushToken(tokens, braceDepth === 0 ? 'tag' : 'number', line.slice(i, j));
            i = j;
            continue;
          }
        }

        if (isDigit(ch) || ((ch === '.' || ch === '-') && i + 1 < len && isDigit(line[i + 1]) && (i === 0 || !isIdentChar(line[i - 1], false)))) {
          let j = i + (ch === '-' ? 1 : 0);
          while (j < len && isDigit(line[j])) j++;
          if (j < len && line[j] === '.' && j + 1 < len && isDigit(line[j + 1])) {
            j++;
            while (j < len && isDigit(line[j])) j++;
          }
          if (j < len && line[j] === '%') {
            j++;
          } else {
            while (j < len && ((line[j] >= 'a' && line[j] <= 'z') || (line[j] >= 'A' && line[j] <= 'Z'))) j++;
          }
          pushToken(tokens, 'number', line.slice(i, j));
          i = j;
          continue;
        }

        if (ch === '{') {
          braceDepth++;
          pushToken(tokens, 'plain', ch);
          i++;
          continue;
        }
        if (ch === '}') {
          braceDepth = Math.max(0, braceDepth - 1);
          pushToken(tokens, 'plain', ch);
          i++;
          continue;
        }
        if (ch === '(') {
          parenDepth++;
          pushToken(tokens, 'plain', ch);
          i++;
          continue;
        }
        if (ch === ')') {
          parenDepth = Math.max(0, parenDepth - 1);
          pushToken(tokens, 'plain', ch);
          i++;
          continue;
        }

        if (isIdentStart(ch, false) || (ch === '-' && i + 1 < len && (isIdentStart(line[i + 1], false) || line[i + 1] === '-'))) {
          let j = i + 1;
          while (j < len && (isIdentChar(line[j], false) || line[j] === '-')) j++;
          let k = j;
          while (k < len && (line[k] === ' ' || line[k] === '\t')) k++;
          const isDeclProp = k < len && line[k] === ':' && line[k + 1] !== ':' && (
            braceDepth > 0 || parenDepth > 0 ||
            (!line.includes('{') && (line.includes(';') || line[k + 1] === ' ' || line[k + 1] === '\t'))
          );
          const type = isDeclProp ? 'property' : (braceDepth === 0 ? 'tag' : 'plain');
          pushToken(tokens, type, line.slice(i, j));
          i = j;
          continue;
        }

        if (ch === '.' && braceDepth === 0 && i + 1 < len && (isIdentStart(line[i + 1], false) || line[i + 1] === '-')) {
          let j = i + 2;
          while (j < len && (isIdentChar(line[j], false) || line[j] === '-')) j++;
          pushToken(tokens, 'property', line.slice(i, j));
          i = j;
          continue;
        }

        pushToken(tokens, 'plain', ch);
        i++;
      }

      return tokens;
    });
  }

  function tokenizeHtml(rawLines) {
    let inComment = false;
    let inTag = false;

    return rawLines.map(line => {
      const tokens = [];
      const len = line.length;
      let i = 0;

      while (i < len) {
        if (inComment) {
          const end = line.indexOf('-->', i);
          if (end < 0) {
            pushToken(tokens, 'comment', line.slice(i));
            break;
          }
          pushToken(tokens, 'comment', line.slice(i, end + 3));
          i = end + 3;
          inComment = false;
          continue;
        }

        if (inTag) {
          const ch = line[i];
          if (ch === '/' && line[i + 1] === '>') {
            pushToken(tokens, 'tag', '/>');
            i += 2;
            inTag = false;
            continue;
          }
          if (ch === '>') {
            pushToken(tokens, 'tag', '>');
            i++;
            inTag = false;
            continue;
          }
          if (ch === '"' || ch === '\'') {
            const end = scanQuoted(line, i, ch, false);
            pushToken(tokens, 'string', line.slice(i, end));
            i = end;
            continue;
          }
          if (ch === '=') {
            pushToken(tokens, 'operator', '=');
            i++;
            continue;
          }
          if (isIdentStart(ch, false) || ch === ':' || ch === '@' || ch === '.') {
            let j = i + 1;
            while (j < len && (isIdentChar(line[j], false) || line[j] === '-' || line[j] === ':' || line[j] === '.')) j++;
            pushToken(tokens, 'attr', line.slice(i, j));
            i = j;
            continue;
          }
          pushToken(tokens, 'plain', ch);
          i++;
          continue;
        }

        const ch = line[i];

        if (ch === '<') {
          if (line.startsWith('<!--', i)) {
            const end = line.indexOf('-->', i + 4);
            if (end < 0) {
              pushToken(tokens, 'comment', line.slice(i));
              inComment = true;
              break;
            }
            pushToken(tokens, 'comment', line.slice(i, end + 3));
            i = end + 3;
            continue;
          }
          if (line[i + 1] === '!' || line[i + 1] === '?') {
            const end = line.indexOf('>', i + 2);
            if (end < 0) {
              pushToken(tokens, 'meta', line.slice(i));
              break;
            }
            pushToken(tokens, 'meta', line.slice(i, end + 1));
            i = end + 1;
            continue;
          }
          let j = i + 1;
          if (line[j] === '/') j++;
          if (j < len && isIdentStart(line[j], false)) {
            while (j < len && (isIdentChar(line[j], false) || line[j] === '-' || line[j] === ':' || line[j] === '.')) j++;
            pushToken(tokens, 'tag', line.slice(i, j));
            i = j;
            inTag = true;
            continue;
          }
        }

        pushToken(tokens, 'plain', ch);
        i++;
      }

      return tokens;
    });
  }

  const SHELL_KEYWORDS = wordSet('if then else elif fi for in do done while until case esac function return exit export local readonly unset set shift source echo printf cd true false break continue select trap eval exec FROM RUN CMD COPY ADD ENV ARG WORKDIR EXPOSE ENTRYPOINT VOLUME USER LABEL HEALTHCHECK SHELL AS STOPSIGNAL ONBUILD param foreach switch try catch finally throw begin process end');

  function tokenizeShell(rawLines) {
    return rawLines.map(line => {
      const tokens = [];
      const len = line.length;
      let i = 0;

      while (i < len) {
        const ch = line[i];

        if (ch === '#' && (i === 0 || line[i - 1] === ' ' || line[i - 1] === '\t' || line[i - 1] === ';')) {
          pushToken(tokens, i === 0 && line[1] === '!' ? 'meta' : 'comment', line.slice(i));
          break;
        }

        if (ch === '"' || ch === '\'' || ch === '`') {
          const end = scanQuoted(line, i, ch, ch !== '\'');
          pushToken(tokens, 'string', line.slice(i, end));
          i = end;
          continue;
        }

        if (ch === '$') {
          if (line[i + 1] === '{') {
            const close = line.indexOf('}', i + 2);
            if (close >= 0) {
              pushToken(tokens, 'meta', line.slice(i, close + 1));
              i = close + 1;
              continue;
            }
          }
          if (i + 1 < len && (isIdentChar(line[i + 1], false) || '?@*#$!-'.includes(line[i + 1]))) {
            let j = i + 2;
            if (isIdentStart(line[i + 1], false)) {
              while (j < len && isIdentChar(line[j], false)) j++;
            }
            pushToken(tokens, 'meta', line.slice(i, j));
            i = j;
            continue;
          }
        }

        if (ch === '-' && (i === 0 || line[i - 1] === ' ' || line[i - 1] === '\t') && i + 1 < len && (isIdentStart(line[i + 1], false) || line[i + 1] === '-')) {
          let j = i + 1;
          while (j < len && (isIdentChar(line[j], false) || line[j] === '-')) j++;
          pushToken(tokens, 'attr', line.slice(i, j));
          i = j;
          continue;
        }

        if (isDigit(ch) && (i === 0 || !isIdentChar(line[i - 1], false))) {
          const end = scanNumber(line, i);
          pushToken(tokens, 'number', line.slice(i, end));
          i = end;
          continue;
        }

        if (isIdentStart(ch, false)) {
          let j = i + 1;
          while (j < len && isIdentChar(line[j], false)) j++;
          const word = line.slice(i, j);
          pushToken(tokens, SHELL_KEYWORDS.has(word) ? 'keyword' : 'plain', word);
          i = j;
          continue;
        }

        if ('|&;><='.includes(ch)) {
          pushToken(tokens, 'operator', ch);
          i++;
          continue;
        }

        pushToken(tokens, 'plain', ch);
        i++;
      }

      return tokens;
    });
  }

  function tokenizeYaml(rawLines) {
    return rawLines.map(line => {
      const tokens = [];
      const len = line.length;
      let i = 0;

      if (/^(?:---|\.\.\.)(?:\s|$)/.test(line)) {
        pushToken(tokens, 'meta', line.slice(0, 3));
        i = 3;
      }

      // Skip leading spaces
      while (i < len && (line[i] === ' ' || line[i] === '\t')) {
        pushToken(tokens, 'plain', line[i]);
        i++;
      }

      if (i < len && line[i] === '#') {
        pushToken(tokens, 'comment', line.slice(i));
        return tokens;
      }

      // List dash
      if (i < len && line[i] === '-' && (i + 1 === len || line[i + 1] === ' ')) {
        pushToken(tokens, 'operator', '-');
        i++;
        while (i < len && line[i] === ' ') {
          pushToken(tokens, 'plain', ' ');
          i++;
        }
      }

      // Check for mapping key: ...
      if (i < len && line[i] !== '#' && line[i] !== '"' && line[i] !== '\'') {
        let colon = -1;
        for (let k = i; k < len; k++) {
          if (line[k] === ':' && (k + 1 === len || line[k + 1] === ' ' || line[k + 1] === '\t')) {
            colon = k;
            break;
          }
          if (line[k] === '#') break;
        }
        if (colon > i) {
          pushToken(tokens, 'property', line.slice(i, colon));
          pushToken(tokens, 'operator', ':');
          i = colon + 1;
        }
      }

      while (i < len) {
        const ch = line[i];

        if (ch === '#' && (i === 0 || line[i - 1] === ' ' || line[i - 1] === '\t')) {
          pushToken(tokens, 'comment', line.slice(i));
          break;
        }

        if (ch === '"' || ch === '\'') {
          const end = scanQuoted(line, i, ch, ch === '"');
          const after = end;
          const isKey = after < len && line[after] === ':' && (after + 1 === len || line[after + 1] === ' ');
          pushToken(tokens, isKey ? 'property' : 'string', line.slice(i, end));
          i = end;
          continue;
        }

        if ((ch === '&' || ch === '*' || ch === '!') && i + 1 < len && line[i + 1] !== ' ') {
          let j = i + 1;
          while (j < len && line[j] !== ' ' && line[j] !== '\t' && line[j] !== ',') j++;
          pushToken(tokens, 'meta', line.slice(i, j));
          i = j;
          continue;
        }

        if (((ch === '-' && i + 1 < len && isDigit(line[i + 1])) || isDigit(ch)) && (i === 0 || ' \t:,[{'.includes(line[i - 1]))) {
          const end = scanNumber(line, ch === '-' ? i + 1 : i);
          if (end === len || ' \t,#]}'.includes(line[end])) {
            pushToken(tokens, 'number', line.slice(i, end));
            i = end;
            continue;
          }
        }

        if (isIdentStart(ch, false) && (i === 0 || ' \t:,[{'.includes(line[i - 1]))) {
          let j = i + 1;
          while (j < len && isIdentChar(line[j], false)) j++;
          const word = line.slice(i, j);
          const lower = word.toLowerCase();
          const isKw = (lower === 'true' || lower === 'false' || lower === 'null' || lower === 'yes' || lower === 'no') && (j === len || ' \t,#]}'.includes(line[j]));
          pushToken(tokens, isKw ? 'keyword' : 'plain', word);
          i = j;
          continue;
        }

        pushToken(tokens, 'plain', ch);
        i++;
      }

      return tokens;
    });
  }

  function tokenizeIni(rawLines) {
    return rawLines.map(line => {
      const tokens = [];
      const len = line.length;
      let i = 0;

      while (i < len && (line[i] === ' ' || line[i] === '\t')) {
        pushToken(tokens, 'plain', line[i]);
        i++;
      }
      if (i >= len) return tokens;

      if (line[i] === '#' || line[i] === ';') {
        pushToken(tokens, 'comment', line.slice(i));
        return tokens;
      }

      if (line[i] === '[') {
        const close = line.lastIndexOf(']');
        if (close > i) {
          pushToken(tokens, 'meta', line.slice(i, close + 1));
          i = close + 1;
          if (i < len) {
            const rest = line.slice(i);
            const cIdx = rest.search(/[#;]/);
            if (cIdx >= 0) {
              pushToken(tokens, 'plain', rest.slice(0, cIdx));
              pushToken(tokens, 'comment', rest.slice(cIdx));
            } else {
              pushToken(tokens, 'plain', rest);
            }
          }
          return tokens;
        }
      }

      // Key = value
      let eq = -1;
      for (let k = i; k < len; k++) {
        if (line[k] === '=') {
          eq = k;
          break;
        }
        if (line[k] === '#' || line[k] === ';' || line[k] === '"' || line[k] === '\'') break;
      }
      if (eq > i) {
        let keyEnd = eq;
        while (keyEnd > i && (line[keyEnd - 1] === ' ' || line[keyEnd - 1] === '\t')) keyEnd--;
        pushToken(tokens, 'property', line.slice(i, keyEnd));
        if (keyEnd < eq) pushToken(tokens, 'plain', line.slice(keyEnd, eq));
        pushToken(tokens, 'operator', '=');
        i = eq + 1;
      }

      while (i < len) {
        const ch = line[i];

        if ((ch === '#' || ch === ';') && (i === 0 || line[i - 1] === ' ' || line[i - 1] === '\t')) {
          pushToken(tokens, 'comment', line.slice(i));
          break;
        }

        if (ch === '"' || ch === '\'') {
          const end = scanQuoted(line, i, ch, ch === '"');
          pushToken(tokens, 'string', line.slice(i, end));
          i = end;
          continue;
        }

        if (((ch === '-' && i + 1 < len && isDigit(line[i + 1])) || isDigit(ch)) && (i === 0 || ' \t=,[{'.includes(line[i - 1]))) {
          const end = scanNumber(line, ch === '-' ? i + 1 : i);
          if (end === len || ' \t,#;]}'.includes(line[end])) {
            pushToken(tokens, 'number', line.slice(i, end));
            i = end;
            continue;
          }
        }

        if (isIdentStart(ch, false)) {
          let j = i + 1;
          while (j < len && isIdentChar(line[j], false)) j++;
          const word = line.slice(i, j);
          const lower = word.toLowerCase();
          const isKw = lower === 'true' || lower === 'false';
          pushToken(tokens, isKw ? 'keyword' : 'plain', word);
          i = j;
          continue;
        }

        pushToken(tokens, 'plain', ch);
        i++;
      }

      return tokens;
    });
  }

  const SQL_KEYWORDS = wordSet('SELECT FROM WHERE JOIN INNER LEFT RIGHT OUTER FULL CROSS ON AS AND OR NOT IN IS NULL TRUE FALSE INSERT INTO VALUES UPDATE SET DELETE CREATE ALTER DROP TABLE INDEX VIEW DATABASE SCHEMA PRIMARY KEY FOREIGN REFERENCES UNIQUE DEFAULT CHECK CONSTRAINT GROUP BY ORDER ASC DESC HAVING LIMIT OFFSET DISTINCT UNION ALL CASE WHEN THEN ELSE END EXISTS BETWEEN LIKE ILIKE WITH RECURSIVE RETURNING BEGIN COMMIT ROLLBACK TRANSACTION IF EXPLAIN ANALYZE TRIGGER FUNCTION PROCEDURE');
  const SQL_TYPES = wordSet('INT INTEGER BIGINT SMALLINT TINYINT SERIAL BIGSERIAL VARCHAR NVARCHAR CHAR NCHAR TEXT BOOLEAN BOOL DATE TIME TIMESTAMP TIMESTAMPTZ NUMERIC DECIMAL FLOAT DOUBLE REAL BLOB BYTEA JSON JSONB UUID');

  function tokenizeSql(rawLines) {
    let inBlockComment = false;
    return rawLines.map(line => {
      const tokens = [];
      const len = line.length;
      let i = 0;

      while (i < len) {
        if (inBlockComment) {
          const end = line.indexOf('*/', i);
          if (end < 0) {
            pushToken(tokens, 'comment', line.slice(i));
            break;
          }
          pushToken(tokens, 'comment', line.slice(i, end + 2));
          i = end + 2;
          inBlockComment = false;
          continue;
        }

        const ch = line[i];

        if (ch === '-' && line[i + 1] === '-') {
          pushToken(tokens, 'comment', line.slice(i));
          break;
        }

        if (ch === '/' && line[i + 1] === '*') {
          const end = line.indexOf('*/', i + 2);
          if (end < 0) {
            pushToken(tokens, 'comment', line.slice(i));
            inBlockComment = true;
            break;
          }
          pushToken(tokens, 'comment', line.slice(i, end + 2));
          i = end + 2;
          continue;
        }

        if (ch === '\'') {
          let j = i + 1;
          while (j < len) {
            if (line[j] === '\'') {
              if (line[j + 1] === '\'') {
                j += 2;
                continue;
              }
              j++;
              break;
            }
            j++;
          }
          pushToken(tokens, 'string', line.slice(i, j));
          i = j;
          continue;
        }

        if (ch === '"') {
          const end = scanQuoted(line, i, '"', true);
          pushToken(tokens, 'string', line.slice(i, end));
          i = end;
          continue;
        }

        if (isDigit(ch)) {
          const end = scanNumber(line, i);
          pushToken(tokens, 'number', line.slice(i, end));
          i = end;
          continue;
        }

        if (isIdentStart(ch, false)) {
          let j = i + 1;
          while (j < len && isIdentChar(line[j], false)) j++;
          const word = line.slice(i, j);
          const upper = word.toUpperCase();
          let type = 'plain';
          if (SQL_KEYWORDS.has(upper)) type = 'keyword';
          else if (SQL_TYPES.has(upper)) type = 'type';
          pushToken(tokens, type, word);
          i = j;
          continue;
        }

        if ('=<>!+-*/%|'.includes(ch)) {
          pushToken(tokens, 'operator', ch);
          i++;
          continue;
        }

        pushToken(tokens, 'plain', ch);
        i++;
      }

      return tokens;
    });
  }

  function tokenizeMarkdownInline(line, start, tokens) {
    const len = line.length;
    let i = start;
    while (i < len) {
      const ch = line[i];

      if (ch === '`') {
        let ticks = 1;
        while (i + ticks < len && line[i + ticks] === '`') ticks++;
        const delim = '`'.repeat(ticks);
        const close = line.indexOf(delim, i + ticks);
        if (close >= 0) {
          pushToken(tokens, 'string', line.slice(i, close + ticks));
          i = close + ticks;
          continue;
        }
      }

      if (ch === '[' ) {
        const closeBracket = line.indexOf(']', i + 1);
        if (closeBracket > i && line[closeBracket + 1] === '(') {
          const closeParen = line.indexOf(')', closeBracket + 2);
          if (closeParen > closeBracket + 1) {
            pushToken(tokens, 'attr', line.slice(i, closeBracket + 1));
            pushToken(tokens, 'string', line.slice(closeBracket + 1, closeParen + 1));
            i = closeParen + 1;
            continue;
          }
        }
      }

      if ((ch === '*' && line[i + 1] === '*') || (ch === '_' && line[i + 1] === '_')) {
        const delim = ch + ch;
        const close = line.indexOf(delim, i + 2);
        if (close > i + 2) {
          pushToken(tokens, 'keyword', line.slice(i, close + 2));
          i = close + 2;
          continue;
        }
      }

      if (ch === '<' && line.startsWith('<!--', i)) {
        const close = line.indexOf('-->', i + 4);
        if (close >= 0) {
          pushToken(tokens, 'comment', line.slice(i, close + 3));
          i = close + 3;
          continue;
        }
      }

      pushToken(tokens, 'plain', ch);
      i++;
    }
  }

  function tokenizeMarkdown(rawLines) {
    let fence = null;
    return rawLines.map(line => {
      const tokens = [];
      if (!line) return tokens;

      const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
      if (fenceMatch) {
        const marker = fenceMatch[1];
        if (!fence) {
          fence = marker;
        } else if (marker[0] === fence[0] && marker.length >= fence.length && !line.trim().slice(marker.length).trim()) {
          fence = null;
        }
        pushToken(tokens, 'meta', line);
        return tokens;
      }

      if (fence) {
        pushToken(tokens, 'string', line);
        return tokens;
      }

      if (/^ {0,3}#{1,6}(?:\s|$)/.test(line)) {
        pushToken(tokens, 'keyword', line);
        return tokens;
      }

      if (/^ {0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
        pushToken(tokens, 'meta', line);
        return tokens;
      }

      const quoteMatch = /^( {0,3}>+)/.exec(line);
      if (quoteMatch) {
        pushToken(tokens, 'meta', quoteMatch[1]);
        tokenizeMarkdownInline(line, quoteMatch[1].length, tokens);
        return tokens;
      }

      const listMatch = /^(\s*)([-*+]|\d+\.)(\s+)/.exec(line);
      if (listMatch) {
        if (listMatch[1]) pushToken(tokens, 'plain', listMatch[1]);
        pushToken(tokens, 'operator', listMatch[2]);
        pushToken(tokens, 'plain', listMatch[3]);
        tokenizeMarkdownInline(line, listMatch[0].length, tokens);
        return tokens;
      }

      tokenizeMarkdownInline(line, 0, tokens);
      return tokens;
    });
  }

  const TOKENIZERS = {
    js: rawLines => tokenizeCLike(rawLines, 'js'),
    ts: rawLines => tokenizeCLike(rawLines, 'ts'),
    c: rawLines => tokenizeCLike(rawLines, 'c'),
    cpp: rawLines => tokenizeCLike(rawLines, 'cpp'),
    csharp: rawLines => tokenizeCLike(rawLines, 'csharp'),
    java: rawLines => tokenizeCLike(rawLines, 'java'),
    rust: rawLines => tokenizeCLike(rawLines, 'rust'),
    go: rawLines => tokenizeCLike(rawLines, 'go'),
    shader: rawLines => tokenizeCLike(rawLines, 'shader'),
    python: tokenizePython,
    lua: tokenizeLua,
    json: tokenizeJson,
    css: tokenizeCss,
    html: tokenizeHtml,
    shell: tokenizeShell,
    yaml: tokenizeYaml,
    ini: tokenizeIni,
    sql: tokenizeSql,
    markdown: tokenizeMarkdown,
  };

  function tokenizeCode(text, language, maxLines = 3000) {
    if (text == null) return { lines: [], totalLines: 0, highlighted: false };
    const normalized = String(text).replace(/\r\n?/g, '\n');
    if (normalized === '') return { lines: [], totalLines: 0, highlighted: false };
    const rawLines = normalized.split('\n');
    const tokenizer = language && language !== 'plain' ? TOKENIZERS[language] : null;
    if (!tokenizer || rawLines.length > maxLines) {
      return {
        lines: rawLines.map(l => (l ? [{ type: 'plain', text: l }] : [])),
        totalLines: rawLines.length,
        highlighted: false,
      };
    }
    return {
      lines: tokenizer(rawLines),
      totalLines: rawLines.length,
      highlighted: true,
    };
  }

  // --- Diff parsing & inline diff ---

  function computeInlineDiff(oldText, newText) {
    if (
      typeof oldText !== 'string' ||
      typeof newText !== 'string' ||
      !oldText ||
      !newText ||
      oldText === newText ||
      oldText.length > 2000 ||
      newText.length > 2000
    ) {
      return null;
    }

    const minLen = Math.min(oldText.length, newText.length);
    let prefix = 0;
    while (prefix < minLen && oldText.charCodeAt(prefix) === newText.charCodeAt(prefix)) {
      prefix++;
    }

    let suffix = 0;
    const maxSuffix = minLen - prefix;
    while (
      suffix < maxSuffix &&
      oldText.charCodeAt(oldText.length - 1 - suffix) === newText.charCodeAt(newText.length - 1 - suffix)
    ) {
      suffix++;
    }

    const maxLen = Math.max(oldText.length, newText.length);
    if (prefix + suffix < 0.2 * maxLen) return null;

    const oldParts = [];
    const newParts = [];
    if (prefix > 0) {
      const p = oldText.slice(0, prefix);
      oldParts.push({ text: p, changed: false });
      newParts.push({ text: p, changed: false });
    }
    const oldMid = oldText.slice(prefix, oldText.length - suffix);
    const newMid = newText.slice(prefix, newText.length - suffix);
    if (oldMid) oldParts.push({ text: oldMid, changed: true });
    if (newMid) newParts.push({ text: newMid, changed: true });
    if (suffix > 0) {
      const s = oldText.slice(oldText.length - suffix);
      oldParts.push({ text: s, changed: false });
      newParts.push({ text: s, changed: false });
    }

    return { oldParts, newParts };
  }

  const GIT_HEADER_RE = /^(diff --git |index |--- |\+\+\+ |old mode |new mode |deleted file mode |new file mode |rename from |rename to |copy from |copy to |similarity index |dissimilarity index )/;
  const HUNK_RE = /^(@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@)(.*)$/;

  function splitDiffLines(text) {
    if (!text) return [];
    const normalized = String(text).replace(/\r\n?/g, '\n');
    if (normalized === '') return [];
    const rawLines = normalized.split('\n');
    if (normalized.endsWith('\n')) rawLines.pop();
    return rawLines;
  }

  function isHunklessPatch(rawLines) {
    let hasChange = false;
    for (let i = 0; i < rawLines.length; i++) {
      const line = rawLines[i];
      if (!line) continue;
      if (line.startsWith('+++ ') || line.startsWith('--- ')) return false;
      const ch = line[0];
      if (ch === '+' || ch === '-') hasChange = true;
      else if (ch !== ' ' && ch !== '\\') return false;
    }
    return hasChange;
  }

  function parseUnifiedDiff(text, maxLines = 4000) {
    const rawLines = splitDiffLines(text);
    const totalLines = rawLines.length;
    if (totalLines === 0) {
      return {
        metadata: [],
        lines: [],
        added: 0,
        removed: 0,
        hunks: 0,
        truncated: false,
        totalLines: 0,
        isDiff: false,
      };
    }

    const limit = Math.min(totalLines, maxLines);
    const truncated = totalLines > maxLines;
    const metadata = [];
    const lines = [];
    let inHunk = false;
    let sawGitHeader = false;
    let oldNum = 0;
    let newNum = 0;
    let added = 0;
    let removed = 0;
    let hunks = 0;

    for (let i = 0; i < limit; i++) {
      const line = rawLines[i];

      if (line.startsWith('diff --git ')) {
        inHunk = false;
        sawGitHeader = true;
        metadata.push(line);
        continue;
      }

      const hunkMatch = HUNK_RE.exec(line);
      if (hunkMatch) {
        inHunk = true;
        oldNum = Number(hunkMatch[2]);
        newNum = Number(hunkMatch[3]);
        hunks++;
        lines.push({
          type: 'hunk',
          sign: '',
          content: line,
          range: hunkMatch[1],
          heading: hunkMatch[4].trim(),
          oldLine: null,
          newLine: null,
          inline: null,
        });
        continue;
      }

      if (!inHunk) {
        if (GIT_HEADER_RE.test(line)) {
          sawGitHeader = true;
          metadata.push(line);
        } else {
          lines.push({
            type: 'meta',
            sign: '',
            content: line,
            oldLine: null,
            newLine: null,
            inline: null,
          });
        }
        continue;
      }

      if (line.startsWith('+')) {
        added++;
        lines.push({
          type: 'add',
          sign: '+',
          content: line.slice(1),
          oldLine: null,
          newLine: newNum++,
          inline: null,
        });
      } else if (line.startsWith('-')) {
        removed++;
        lines.push({
          type: 'remove',
          sign: '-',
          content: line.slice(1),
          oldLine: oldNum++,
          newLine: null,
          inline: null,
        });
      } else if (line.startsWith('\\')) {
        lines.push({
          type: 'meta',
          sign: '',
          content: line,
          oldLine: null,
          newLine: null,
          inline: null,
        });
      } else if (line.startsWith(' ') || line === '') {
        lines.push({
          type: 'context',
          sign: ' ',
          content: line.startsWith(' ') ? line.slice(1) : line,
          oldLine: oldNum++,
          newLine: newNum++,
          inline: null,
        });
      } else {
        lines.push({
          type: 'meta',
          sign: '',
          content: line,
          oldLine: null,
          newLine: null,
          inline: null,
        });
      }
    }

    let hunklessDiff = false;
    if (hunks === 0 && !sawGitHeader && isHunklessPatch(rawLines.slice(0, limit))) {
      hunklessDiff = true;
      lines.length = 0;
      for (let i = 0; i < limit; i++) {
        const line = rawLines[i];
        if (line.startsWith('+')) {
          added++;
          lines.push({ type: 'add', sign: '+', content: line.slice(1), oldLine: null, newLine: null, inline: null });
        } else if (line.startsWith('-')) {
          removed++;
          lines.push({ type: 'remove', sign: '-', content: line.slice(1), oldLine: null, newLine: null, inline: null });
        } else if (line.startsWith('\\')) {
          lines.push({ type: 'meta', sign: '', content: line, oldLine: null, newLine: null, inline: null });
        } else {
          lines.push({ type: 'context', sign: ' ', content: line.startsWith(' ') ? line.slice(1) : line, oldLine: null, newLine: null, inline: null });
        }
      }
    }

    // Attach inline word/char diffs to balanced remove/add blocks (1..8 lines)
    let idx = 0;
    while (idx < lines.length) {
      if (lines[idx].type !== 'remove') {
        idx++;
        continue;
      }
      const remStart = idx;
      while (idx < lines.length && lines[idx].type === 'remove') idx++;
      const remCount = idx - remStart;
      const addStart = idx;
      while (idx < lines.length && lines[idx].type === 'add') idx++;
      const addCount = idx - addStart;
      if (remCount === addCount && remCount >= 1 && remCount <= 8) {
        for (let k = 0; k < remCount; k++) {
          const rem = lines[remStart + k];
          const add = lines[addStart + k];
          const inlineDiff = computeInlineDiff(rem.content, add.content);
          if (inlineDiff) {
            rem.inline = inlineDiff.oldParts;
            add.inline = inlineDiff.newParts;
          }
        }
      }
    }

    return {
      metadata,
      lines,
      added,
      removed,
      hunks,
      truncated,
      totalLines,
      isDiff: hunks > 0 || sawGitHeader || hunklessDiff,
    };
  }

  function summarizeSessionDiff(diffText) {
    const rawLines = splitDiffLines(diffText);
    let inHunk = false;
    let sawHunk = false;
    let sawGitHeader = false;
    let added = 0;
    let removed = 0;
    for (let i = 0; i < rawLines.length; i++) {
      const line = rawLines[i];
      if (line.startsWith('diff --git ')) {
        inHunk = false;
        sawGitHeader = true;
        continue;
      }
      if (HUNK_RE.test(line)) {
        inHunk = true;
        sawHunk = true;
        continue;
      }
      if (!inHunk) {
        if (GIT_HEADER_RE.test(line)) sawGitHeader = true;
        continue;
      }
      if (line.startsWith('+')) added++;
      else if (line.startsWith('-')) removed++;
    }
    if (!sawHunk && !sawGitHeader && isHunklessPatch(rawLines)) {
      for (let i = 0; i < rawLines.length; i++) {
        if (rawLines[i].startsWith('+')) added++;
        else if (rawLines[i].startsWith('-')) removed++;
      }
    }
    return { added, removed };
  }

  // --- Formatting helpers ---

  function formatBytes(bytes) {
    if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10240 ? 1 : 0)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  const STATUS_MAP = Object.freeze({
    M: { code: 'M', label: 'Modified', tone: 'modified' },
    A: { code: 'A', label: 'Added', tone: 'added' },
    D: { code: 'D', label: 'Deleted', tone: 'deleted' },
    R: { code: 'R', label: 'Renamed', tone: 'renamed' },
    C: { code: 'C', label: 'Copied', tone: 'renamed' },
    U: { code: '!', label: 'Conflict', tone: 'conflict' },
    T: { code: 'T', label: 'Type changed', tone: 'modified' },
  });

  function describeStatus(status, kind) {
    const s = String(status || '').trim().toUpperCase();
    if (kind === 'untracked' || s === '?' || s === '??') {
      return { code: 'U', label: 'Untracked', tone: 'untracked' };
    }
    if (STATUS_MAP[s]) return { ...STATUS_MAP[s] };
    return { code: 'E', label: 'Edited', tone: 'session' };
  }

  return {
    detectFileType,
    tokenizeCode,
    parseUnifiedDiff,
    computeInlineDiff,
    summarizeSessionDiff,
    formatBytes,
    splitPath,
    describeStatus,
  };
})();
if (typeof module !== 'undefined') module.exports = HarnessWorkspaceFormat;
