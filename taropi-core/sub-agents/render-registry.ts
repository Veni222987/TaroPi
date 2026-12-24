import {
	createBashToolDefinition,
	createEditToolDefinition,
	createFindToolDefinition,
	createGrepToolDefinition,
	createLsToolDefinition,
	createPowerShellToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	type ExtensionAPI,
	type MarkdownMessageType,
	type MarkdownTransformContext,
	type MarkdownTransformer,
	type MarkdownTransformerOptions,
	type MessageRenderer,
	type ToolDefinition,
	type ToolRendererResolver,
	type ToolRenderers,
} from "@earendil-works/pi-coding-agent";

const DEFAULT_MESSAGE_TYPES: readonly MarkdownMessageType[] = ["user", "assistant", "assistant-thinking"];

type ToolLike = ToolDefinition<any, any, any>;

const BUILT_IN_FACTORIES: Record<string, (cwd: string) => ToolLike> = {
	read: (cwd) => createReadToolDefinition(cwd) as unknown as ToolLike,
	bash: (cwd) => createBashToolDefinition(cwd) as unknown as ToolLike,
	powershell: (cwd) => createPowerShellToolDefinition(cwd) as unknown as ToolLike,
	edit: (cwd) => createEditToolDefinition(cwd) as unknown as ToolLike,
	write: (cwd) => createWriteToolDefinition(cwd) as unknown as ToolLike,
	grep: (cwd) => createGrepToolDefinition(cwd) as unknown as ToolLike,
	find: (cwd) => createFindToolDefinition(cwd) as unknown as ToolLike,
	ls: (cwd) => createLsToolDefinition(cwd) as unknown as ToolLike,
};

// RenderRegistry 记录 TaroPi 及其收编扩展注册的工具、渲染器和 Markdown 转换器，
// 供子会话视图按与主界面相同的顺序调用。
export class RenderRegistry {
	private readonly tools = new Map<string, ToolLike>();
	private readonly toolRenderers: ToolRendererResolver[] = [];
	private readonly markdownTransformers: Array<{ transformer: MarkdownTransformer; messageTypes: ReadonlySet<MarkdownMessageType> }> = [];
	private readonly messageRenderers = new Map<string, MessageRenderer>();
	private readonly builtIns = new Map<string, ToolRenderers | undefined>();

	addTool(tool: ToolLike): void {
		this.tools.set(tool.name, tool);
	}

	addToolRenderer(resolver: ToolRendererResolver): void {
		this.toolRenderers.push(resolver);
	}

	addMarkdownTransformer(transformer: MarkdownTransformer, options?: MarkdownTransformerOptions): void {
		const messageTypes = new Set<MarkdownMessageType>(options?.messageTypes ?? DEFAULT_MESSAGE_TYPES);
		this.markdownTransformers.push({ transformer, messageTypes });
	}

	addMessageRenderer(customType: string, renderer: MessageRenderer): void {
		this.messageRenderers.set(customType, renderer);
	}

	getMessageRenderer(customType: string): MessageRenderer | undefined {
		return this.messageRenderers.get(customType);
	}

	// getMarkdownTransformers 返回与 Pi 扩展运行器相同的按消息类型过滤的转换器。
	getMarkdownTransformers(): MarkdownTransformer[] {
		return this.markdownTransformers.map(({ transformer, messageTypes }) => (
			(markdown: string, context: MarkdownTransformContext) => (
				messageTypes.has(context.messageType) ? transformer(markdown, context) : markdown
			)
		));
	}

	// resolveToolRenderers 按“扩展渲染器链 → TaroPi 工具定义 + Pi 内置定义”解析工具渲染器。
	resolveToolRenderers(toolName: string, cwd: string): ToolRenderers | undefined {
		const resolve = (index: number): ToolRenderers | undefined => (
			index < this.toolRenderers.length
				? this.toolRenderers[index]!(toolName, () => resolve(index + 1))
				: this.baseRenderers(toolName, cwd)
		);
		return resolve(0);
	}

	private baseRenderers(toolName: string, cwd: string): ToolRenderers | undefined {
		const own = this.tools.get(toolName);
		const builtIn = this.builtInRenderers(toolName, cwd);
		if (!own) return builtIn;
		if (!builtIn) return own;
		return {
			...own,
			renderCall: own.renderCall ?? builtIn.renderCall,
			renderResult: own.renderResult ?? builtIn.renderResult,
		};
	}

	private builtInRenderers(toolName: string, cwd: string): ToolRenderers | undefined {
		const key = `${toolName}\u0000${cwd}`;
		if (this.builtIns.has(key)) return this.builtIns.get(key);
		let renderers: ToolRenderers | undefined;
		try {
			const factory = BUILT_IN_FACTORIES[toolName];
			renderers = factory ? factory(cwd) : undefined;
		} catch {
			renderers = undefined;
		}
		this.builtIns.set(key, renderers);
		return renderers;
	}
}

// wrapPiWithRegistry 包装 ExtensionAPI，原样转发调用并记录渲染相关注册。
export function wrapPiWithRegistry(pi: ExtensionAPI, registry: RenderRegistry): ExtensionAPI {
	const bound = new Map<PropertyKey, unknown>();
	const cached = (key: PropertyKey, create: () => unknown): unknown => {
		if (!bound.has(key)) bound.set(key, create());
		return bound.get(key);
	};
	return new Proxy(pi, {
		get(target, prop, receiver) {
			if (prop === "registerTool") {
				return cached(prop, () => (tool: ToolLike) => {
					registry.addTool(tool);
					return target.registerTool(tool);
				});
			}
			if (prop === "registerToolRenderer") {
				return cached(prop, () => (resolver: ToolRendererResolver) => {
					registry.addToolRenderer(resolver);
					return target.registerToolRenderer(resolver);
				});
			}
			if (prop === "registerMarkdownTransformer") {
				return cached(prop, () => (transformer: MarkdownTransformer, options?: MarkdownTransformerOptions) => {
					registry.addMarkdownTransformer(transformer, options);
					return target.registerMarkdownTransformer(transformer, options);
				});
			}
			if (prop === "registerMessageRenderer") {
				return cached(prop, () => (customType: string, renderer: MessageRenderer) => {
					registry.addMessageRenderer(customType, renderer);
					return target.registerMessageRenderer(customType, renderer);
				});
			}
			const value = Reflect.get(target, prop, receiver);
			if (typeof value !== "function") return value;
			return cached(prop, () => value.bind(target));
		},
	}) as ExtensionAPI;
}
