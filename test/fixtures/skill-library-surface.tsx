import { render } from "@solidjs/web";
import { SkillLibrary } from "../../apps/kabiro/src/skills/library";
import "@fontsource-variable/inter";
import "@fontsource/sansita/400-italic.css";
import "../../apps/kabiro/src/tokens.css";
import "../../apps/kabiro/src/style.css";
import { fixtureValue } from "./value";

render(
  () => (
    <main class="factory-desktop settings-content" style={{ height: "100dvh" }}>
      <SkillLibrary active />
    </main>
  ),
  fixtureValue(document.getElementById("root"), 'document.getElementById("root")'),
);
