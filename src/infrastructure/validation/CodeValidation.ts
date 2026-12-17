// src/infrastructure/validation/CodeValidation.ts
import * as babelParser from '@babel/parser';

export interface ValidationReport {
  isValid: boolean;
  syntaxErrors: string[];
  missingArtifacts: string[];
}

export class CodeValidatorService {
  /**
   * Valida sintaxis TypeScript/JSX y preservación de integraciones críticas
   */
  validate(rawAstCode: string, reconstructedTs: string, isReact: boolean): ValidationReport {
    const syntaxErrors = this.checkTypeScriptSyntax(reconstructedTs, isReact);
    const missingArtifacts = this.checkCriticalArtifacts(rawAstCode, reconstructedTs);

    return {
      isValid: syntaxErrors.length === 0 && missingArtifacts.length === 0,
      syntaxErrors,
      missingArtifacts,
    };
  }

  private checkTypeScriptSyntax(code: string, isReact: boolean): string[] {
    try {
      babelParser.parse(code, {
        sourceType: 'module',
        plugins: isReact ? ['typescript', 'jsx'] : ['typescript'],
      });
      return [];
    } catch (err: unknown) {
      const parseErr = err as { message?: string; loc?: { line?: number } };
      const line = parseErr.loc?.line ?? 0;
      const message = parseErr.message ?? 'Error de sintaxis TypeScript';
      return [`Línea ${line}: ${message}`];
    }
  }

  private checkCriticalArtifacts(rawCode: string, tsCode: string): string[] {
    const missing: string[] = [];

    const coreKeywords = ['mssql', 'stripe', 'plaid', 'square', 'next-auth', 'zod', 'NextResponse'];
    for (const kw of coreKeywords) {
      if (rawCode.includes(kw) && !tsCode.includes(kw)) {
        missing.push(`Integración omitida: ${kw}`);
      }
    }

    const sqlMatches = rawCode.match(/\b(SELECT|INSERT|UPDATE|DELETE|EXEC|EXECUTE)\b/gi);
    if (sqlMatches && sqlMatches.length > 0) {
      const tsSqlMatches = tsCode.match(/\b(SELECT|INSERT|UPDATE|DELETE|EXEC|EXECUTE)\b/gi);
      if (!tsSqlMatches || tsSqlMatches.length === 0) {
        missing.push('Sentencia SQL presente en origen pero ausente en reconstrucción');
      }
    }

    const statusRegex = /status:\s*(400|401|403|404|409|422|500)/g;
    let match: RegExpExecArray | null;
    while ((match = statusRegex.exec(rawCode)) !== null) {
      const statusCode = match[1];
      if (statusCode && !tsCode.includes(statusCode)) {
        missing.push(`Código HTTP ${statusCode} omitido`);
      }
    }

    return missing;
  }
}