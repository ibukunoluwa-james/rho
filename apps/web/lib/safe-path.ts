/**
 * Only addresses inside this site are followed after signing in. Anything else, such as
 * "//evil.example" or "/\evil.example", gives the fallback.
 */
export function safePath(value: string | null | undefined, fallback: string): string {
  if (!value || value.length > 500 || !value.startsWith("/")) return fallback;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: browsers drop these, which can turn "/\t/" into "//"
  if (/[\u0000-\u001f\u007f\\]/.test(value)) return fallback;
  const base = "http://same-site.invalid";
  let url: URL;
  try {
    url = new URL(value, base);
  } catch {
    return fallback;
  }
  if (url.origin !== base || url.pathname.startsWith("//") || url.pathname.startsWith("/api/"))
    return fallback;
  return `${url.pathname}${url.search}`;
}
