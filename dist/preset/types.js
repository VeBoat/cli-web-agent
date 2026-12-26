/** preset 声明、审计与运行时代际的类型（对照 dsh-agent-preset-registry）。 */
export class PresetError extends Error {
    code;
    details;
    constructor(code, message, details = {}) {
        super(message);
        this.name = 'PresetError';
        this.code = code;
        this.details = details;
    }
}
//# sourceMappingURL=types.js.map