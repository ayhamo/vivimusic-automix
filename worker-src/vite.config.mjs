// Builds analysis.worker.ts with its two libraries into one classic script (README.md, "Building").
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));

// essentia.js was built with an old embind that writes glue code and runs it through Function(),
// which an extension page may not do. These five do the same without it.
const PLAIN = {
  createNamedFunction: `function createNamedFunction(name, body) {
    return function () { return body.apply(this, arguments); };
  }`,
  embind__requireFunction: `function embind__requireFunction(signature, rawFunction) {
    signature = readLatin1String(signature);
    var dynCall = Module["dynCall_" + signature];
    if (typeof dynCall !== "function") throwBindingError("unknown function pointer with signature " + signature + ": " + rawFunction);
    return function () { return dynCall.apply(null, [rawFunction].concat(Array.prototype.slice.call(arguments))); };
  }`,
  craftInvokerFunction: `function craftInvokerFunction(humanName, argTypes, classType, cppInvokerFunc, cppTargetFunc) {
    var argCount = argTypes.length;
    if (argCount < 2) throwBindingError("argTypes array size mismatch! Must at least get return value and 'this' types!");
    var isMethod = argTypes[1] !== null && classType !== null;
    var needsStack = argTypes.some(function (t, i) { return i > 0 && t !== null && t.destructorFunction === undefined; });
    var returns = argTypes[0].name !== "void", want = argCount - 2;
    return function () {
      if (arguments.length !== want) throwBindingError("function " + humanName + " called with " + arguments.length + " arguments, expected " + want + " args!");
      var destructors = needsStack ? [] : null, first = isMethod ? 1 : 2;
      var wired = [];
      if (isMethod) wired.push(argTypes[1].toWireType(destructors, this));
      for (var i = 0; i < want; ++i) wired.push(argTypes[i + 2].toWireType(destructors, arguments[i]));
      var rv = cppInvokerFunc.apply(null, [cppTargetFunc].concat(wired));
      if (needsStack) runDestructors(destructors);
      else for (var k = first; k < argCount; ++k) if (argTypes[k].destructorFunction !== null) argTypes[k].destructorFunction(wired[k - first]);
      if (returns) return argTypes[0].fromWireType(rv);
    };
  }`,
  __emval_get_method_caller: `function __emval_get_method_caller(argCount, argTypes) {
    var types = __emval_lookupTypes(argCount, argTypes), retType = types[0], params = types.slice(1);
    return __emval_addMethodCaller(function (handle, name, destructors, args) {
      var offset = 0;
      var values = params.map(function (t) { var v = t.readValueFromPointer(args + offset); offset += t.argPackAdvance; return v; });
      var rv = handle[name].apply(handle, values);
      params.forEach(function (t, i) { if (t.deleteObject) t.deleteObject(values[i]); });
      if (!retType.isVoid) return retType.toWireType(destructors, rv);
    });
  }`,
  craftEmvalAllocator: `function craftEmvalAllocator(argCount) {
    return function (constructor, argTypes, args) {
      var values = [];
      for (var i = 0; i < argCount; ++i) {
        var t = requireRegisteredType(Module["HEAP32"][(argTypes >>> 2) + i], "parameter " + i);
        values.push(t.readValueFromPointer(args));
        args += t.argPackAdvance;
      }
      return __emval_register(Reflect.construct(constructor, values));
    };
  }`,
};

// [start, end) of "function name(…){…}" in the source, strings skipped
function span(code, name) {
  const at = code.indexOf(`function ${name}(`);
  if (at < 0 || code.indexOf(`function ${name}(`, at + 1) >= 0) throw new Error(`essentia.js: expected one ${name}`);
  let depth = 0, quote = '';
  for (let i = code.indexOf('{', at); i < code.length; i++) {
    const c = code[i];
    if (quote) { if (c === '\\') i++; else if (c === quote) quote = ''; continue; }
    if (c === '"' || c === "'" || c === '`') quote = c;
    else if (c === '{') depth++;
    else if (c === '}' && !--depth) return [at, i + 1];
  }
  throw new Error(`essentia.js: ${name} has no end`);
}

const withoutFunction = {
  name: 'essentia-without-function',
  transform(code, id) {
    if (!id.includes('essentia-wasm.es')) return null;
    for (const name in PLAIN) {
      const [a, b] = span(code, name);
      code = code.slice(0, a) + PLAIN[name] + code.slice(b);
    }
    if (/new Function|new_\(Function/.test(code)) throw new Error('essentia.js: a call of Function() is left');
    return { code, map: null };
  },
};

export default {
  root: here,
  base: './',
  plugins: [withoutFunction],
  build: {
    outDir: 'dist',
    target: 'esnext',
    modulePreload: false,
    // the engine's .wasm stays a file of its own; the host gives its address
    assetsInlineLimit: 0,
    rollupOptions: {
      input: here + 'analysis.worker.ts',
      // (the libraries' licence headers stay in)
      output: { entryFileNames: 'analysis.worker.js', inlineDynamicImports: true, comments: { legal: true, annotation: false, jsdoc: false } },
    },
  },
};
