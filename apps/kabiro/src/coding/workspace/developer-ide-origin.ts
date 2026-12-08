import { isolatedRuntimeOrigin } from "../../shared/runtime-origins";

export function developerIDEOrigin(kabiroOrigin: string, userID: string, epoch: number) {
  const origin = new URL(kabiroOrigin);
  const secure = origin.protocol === "https:";
  // Cookies do not distinguish ports. Keep both Kabiro and upstream Theia
  // cookies separate when local installations share an account and epoch.
  const listener = `${secure ? "s" : "h"}${origin.port || (secure ? "443" : "80")}`;
  return isolatedRuntimeOrigin(
    kabiroOrigin,
    `${userID.replaceAll("-", "")}-${epoch}-${listener}-editor`,
  );
}
