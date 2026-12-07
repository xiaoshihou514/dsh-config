/**
 * 宿主 Remote 服务用 TC39 标准装饰器（`@Remote`）；tsdown 与 vitest 都不降级它们，交给
 * TypeScript 转成 `__esDecorate`（与官方包的产物一致）。只处理含 `@Remote` 的文件。
 */
import ts from "typescript";

export const tc39Decorators = {
  name: "tc39-decorators",
  enforce: "pre" as const,
  transform(code: string, id: string) {
    if (!/\.tsx?$/.test(id) || !code.includes("@Remote")) return null;
    const out = ts.transpileModule(code, {
      fileName: id,
      compilerOptions: {
        target: ts.ScriptTarget.ES2023,
        module: ts.ModuleKind.ESNext,
        sourceMap: true,
        verbatimModuleSyntax: true,
        jsx: ts.JsxEmit.ReactJSX,
      },
    });
    return { code: out.outputText.replace(/\/\/# sourceMappingURL=.*$/m, ""), map: out.sourceMapText, moduleType: "js" as const };
  },
};
