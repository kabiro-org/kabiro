const digestReference = /^[a-zA-Z0-9.:/-]+@sha256:[a-f0-9]{64}$/;

export function requirePinnedImage(value: unknown) {
  if (typeof value !== "string" || !digestReference.test(value))
    throw new Error(
      "Factory requires an exact image digest; publish the approved runtime images first",
    );
}
