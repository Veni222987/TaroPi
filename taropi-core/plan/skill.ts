import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { stripFrontmatter, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";

const SKILL_PREFIX = "skill:";

interface PlanSkillInfo {
	name: string;
	description?: string;
	filePath: string;
	baseDir: string;
}

type ParsedPlanInput = { kind: "empty" } | { kind: "plain"; task: string }
	| { kind: "missing-task"; skillName: string }
	| { kind: "skill"; skillName: string; task: string; rawArgs: string };

// completePlanSkillArguments 仅补全 /plan 以斜杠起始的第一个参数。
export function completePlanSkillArguments(pi: ExtensionAPI, argumentPrefix: string): AutocompleteItem[] | null {
	if (!argumentPrefix.startsWith("/") || /\s/.test(argumentPrefix)) return null;
	const raw = argumentPrefix.slice(1).toLowerCase();
	const qualified = raw.startsWith(SKILL_PREFIX);
	const query = qualified ? raw.slice(SKILL_PREFIX.length) : raw;
	const direct: AutocompleteItem[] = [];
	const qualifiedOnly: AutocompleteItem[] = [];
	for (const skill of listLoadedPlanSkills(pi).values()) {
		const name = skill.name.toLowerCase();
		const label = `/${SKILL_PREFIX}${skill.name}`;
		const item = { value: `${label} `, label, description: skill.description };
		if (name.startsWith(query)) direct.push(item);
		else if (!qualified && `${SKILL_PREFIX}${name}`.startsWith(raw)) qualifiedOnly.push(item);
	}
	return direct.length || qualifiedOnly.length ? [...direct, ...qualifiedOnly] : null;
}

// parsePlanInput 仅将完整语法 /skill:名称 识别为显式 Skill 参数。
export function parsePlanInput(args: string): ParsedPlanInput {
	const rawArgs = args.trim();
	if (!rawArgs) return { kind: "empty" };
	const match = /^\/skill:([^\s]+)(?:\s+([\s\S]+))?$/.exec(rawArgs);
	if (!match) return { kind: "plain", task: rawArgs };
	const [, skillName, task] = match;
	return task ? { kind: "skill", skillName: skillName!, task, rawArgs } : { kind: "missing-task", skillName: skillName! };
}

// loadPlanSkillBlock 只从 Pi 已加载的命令解析文件，按原生 Skill 块格式加载正文。
export function loadPlanSkillBlock(pi: ExtensionAPI, skillName: string): { block: string } | { message: string } {
	const skill = listLoadedPlanSkills(pi).get(skillName);
	if (!skill) return { message: `Skill「${skillName}」未加载` };
	try {
		const body = stripFrontmatter(readFileSync(skill.filePath, "utf8")).trim();
		if (!body) return { message: `Skill「${skillName}」正文为空` };
		return { block: `<skill name="${skill.name}" location="${skill.filePath}">\nReferences are relative to ${skill.baseDir}.\n\n${body}\n</skill>` };
	} catch {
		return { message: `无法读取 Skill「${skillName}」` };
	}
}

function listLoadedPlanSkills(pi: ExtensionAPI): Map<string, PlanSkillInfo> {
	const skills = new Map<string, PlanSkillInfo>();
	for (const command of pi.getCommands?.() ?? []) {
		if (command.source !== "skill" || !command.name.startsWith(SKILL_PREFIX)) continue;
		const name = command.name.slice(SKILL_PREFIX.length);
		const filePath = command.sourceInfo?.path;
		if (!name || /\s/.test(name) || !filePath || skills.has(name)) continue;
		skills.set(name, { name, description: command.description, filePath, baseDir: command.sourceInfo.baseDir || dirname(filePath) });
	}
	return skills;
}
