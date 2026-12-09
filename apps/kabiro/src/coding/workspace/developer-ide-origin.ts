import { isolatedRuntimeOrigin } from "../../shared/runtime-origins";

export function developerIDEOrigin(kabiroOrigin: string, userID: string, epoch: number) {
  const origin = new URL(kabiroOrigin);
  const secure = origin.protocol === "https:";
  const port = origin.port || (secure ? "443" : "80");
  // Cookies do not distinguish ports. Keep both Kabiro and upstream Theia
  // cookies separate when non-standard ports or HTTP listeners share an account and epoch,
  // while omitting the redundant listener tag on standard HTTPS (:443).
  const listener = secure && port === "443" ? "" : `-${secure ? "s" : "h"}${port}`;
  return isolatedRuntimeOrigin(
    kabiroOrigin,
    `${userID.replaceAll("-", "")}-${epoch}${listener}-editor`,
  );
}
