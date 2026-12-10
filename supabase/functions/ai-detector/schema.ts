export const ANALYSIS_JSON_SCHEMA = {
  type: 'object',
  properties: {
    is_ai_generated: { type: 'boolean' },
    confidence_percentage: { type: 'number' },
    risk_level: { type: 'string', enum: ['Bajo', 'Medio', 'Alto'] },
    indicators: { type: 'array', items: { type: 'string' } },
    summary: { type: 'string' },
  },
  required: ['is_ai_generated', 'confidence_percentage', 'risk_level', 'indicators', 'summary'],
  additionalProperties: false,
} as const;

export type AnalysisResult = {
  is_ai_generated: boolean;
  confidence_percentage: number;
  risk_level: 'Bajo' | 'Medio' | 'Alto';
  indicators: string[];
  summary: string;
};

export function validateAnalysis(value: unknown): AnalysisResult {
  if (!value || typeof value !== 'object') throw new Error('Gemini devolvió un resultado inválido.');
  const result = value as Record<string, unknown>;
  if (typeof result.is_ai_generated !== 'boolean' ||
      typeof result.confidence_percentage !== 'number' || !Number.isFinite(result.confidence_percentage) ||
      !['Bajo', 'Medio', 'Alto'].includes(String(result.risk_level)) ||
      !Array.isArray(result.indicators) || !result.indicators.every(item => typeof item === 'string') ||
      typeof result.summary !== 'string') {
    throw new Error('Gemini devolvió datos que no cumplen el formato esperado.');
  }
  return {
    is_ai_generated: result.is_ai_generated,
    confidence_percentage: Math.max(0, Math.min(100, result.confidence_percentage)),
    risk_level: result.risk_level as AnalysisResult['risk_level'],
    indicators: (result.indicators as string[]).slice(0, 12).map(item => item.slice(0, 400)),
    summary: result.summary.slice(0, 1500),
  };
}
