import { discoverSkillsWithWarnings, reviewProjectSkills } from "../src/core/skills.ts";
import { testWorkspace } from "./testWorkspace.ts";

/** For generated fixtures only. Keep approvals out of the developer's home. */
export function approveTestSkills(workspace: string) {
  const previous = process.env.HARNESS_HOME;
  process.env.HARNESS_HOME = testWorkspace("fixture-skills");
  const { project } = discoverSkillsWithWarnings(workspace);
  reviewProjectSkills(workspace, project.map(s => s.revision), "trust");
  return () => {
    if (previous === undefined) delete process.env.HARNESS_HOME;
    else process.env.HARNESS_HOME = previous;
  };
}
