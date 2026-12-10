const TYPE_EXTENSION = /\.(?:ts|js|mjs|cjs|json|node)$/;

export async function resolve(specifier, context, nextResolve) {
  if (
    (specifier.startsWith("./") || specifier.startsWith("../")) &&
    !TYPE_EXTENSION.test(specifier)
  ) {
    return nextResolve(`${specifier}.ts`, context);
  }
  return nextResolve(specifier, context);
}
