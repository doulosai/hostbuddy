/**
 * Resolve extensionless TypeScript imports the way the Vercel compiler does.
 * The product sources import "../lib/db" without a suffix.
 */
export async function resolve(specifier, context, nextResolve) {
  if (
    (specifier.startsWith("./") || specifier.startsWith("../")) &&
    !/\.(?:[cm]?js|json|ts|tsx|mjs|cjs)$/.test(specifier)
  ) {
    return nextResolve(`${specifier}.ts`, context);
  }
  return nextResolve(specifier, context);
}
