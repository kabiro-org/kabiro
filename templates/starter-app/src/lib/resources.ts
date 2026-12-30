export const RESOURCE_CATEGORIES = ["docs", "tools", "environments", "team"] as const;
export type ResourceCategory = (typeof RESOURCE_CATEGORIES)[number];

export interface TeamResourceItem {
  id: string;
  title: string;
  url: string;
  description: string;
  category: ResourceCategory;
  pinned: boolean;
  createdAt: string;
}
