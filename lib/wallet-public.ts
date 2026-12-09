/**
 * Public Apixis Wallet origin for links people see (Cixy, pricing, Buy Ixis).
 * The server API host stays APIXIS_WALLET_API_URL in the Wallet SDK. Never show a vercel.app address.
 */

export const WALLET_PUBLIC_ORIGIN = "https://wallet.apixis.dev";

/** Buy Ixis link. The return host must be on the Wallet allowlist. */
export function publicBuyIxisUrl(product: string, returnUrl: string): string {
  const u = new URL(`${WALLET_PUBLIC_ORIGIN}/buy`);
  u.searchParams.set("product", product);
  u.searchParams.set("return_url", returnUrl);
  return u.toString();
}
