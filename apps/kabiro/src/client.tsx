import { render } from "@solidjs/web";
import { RouterProvider } from "@tanstack/solid-router";
import { getRouter } from "./router";

const root = document.getElementById("root");
if (!root) throw new Error("Kabiro root element #root is missing");

const router = getRouter();
render(() => <RouterProvider router={router} />, root);
