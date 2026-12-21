import { HttpClient } from '@angular/common/http';
import { Injectable, inject, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import type {
  AnswerPyramidQuestionsInput,
  CreatePyramidBlockInput,
  CreatePyramidLayerInput,
  PyramidGenerationBrief,
  PyramidGenerationStatus,
  PyramidRoadmap,
  UpdatePyramidBlockInput,
  UpdatePyramidLayerInput,
  UpdatePyramidMetaInput,
} from '../../../../shared/roadmap-pyramid';

const API_BASE = '/api/roadmap/pyramid';

@Injectable({ providedIn: 'root' })
export class PyramidApiService {
  private readonly http = inject(HttpClient);

  public readonly roadmap = signal<PyramidRoadmap | null>(null);
  public readonly generation = signal<PyramidGenerationStatus | null>(null);
  public readonly loading = signal(false);
  public readonly generating = signal(false);
  public readonly error = signal<string | null>(null);

  public async load(): Promise<void> {
    this.loading.set(true);
    this.error.set(null);
    try {
      const [data, gen] = await Promise.all([
        firstValueFrom(this.http.get<PyramidRoadmap>(API_BASE)),
        firstValueFrom(this.http.get<PyramidGenerationStatus>(`${API_BASE}/generation`)).catch(() => null),
      ]);
      this.roadmap.set(data);
      this.generation.set(gen);
    } catch (err) {
      this.error.set(this.extractMessage(err, 'Не удалось загрузить пирамиду роадмапа.'));
    } finally {
      this.loading.set(false);
    }
  }

  public async loadGeneration(): Promise<PyramidGenerationStatus | null> {
    try {
      const gen = await firstValueFrom(this.http.get<PyramidGenerationStatus>(`${API_BASE}/generation`));
      this.generation.set(gen);
      return gen;
    } catch {
      return null;
    }
  }

  public async startGeneration(brief: PyramidGenerationBrief): Promise<PyramidGenerationStatus> {
    this.generating.set(true);
    this.error.set(null);
    try {
      const gen = await firstValueFrom(this.http.post<PyramidGenerationStatus>(`${API_BASE}/generate`, brief));
      this.generation.set(gen);
      return gen;
    } catch (err) {
      const msg = this.extractMessage(err, 'Не удалось запустить агентов для построения пирамиды.');
      this.error.set(msg);
      throw new Error(msg);
    } finally {
      this.generating.set(false);
    }
  }

  public async answerGenerationQuestions(input: AnswerPyramidQuestionsInput): Promise<PyramidGenerationStatus> {
    this.generating.set(true);
    this.error.set(null);
    try {
      const gen = await firstValueFrom(
        this.http.post<PyramidGenerationStatus>(`${API_BASE}/generation/answer`, input),
      );
      this.generation.set(gen);
      return gen;
    } catch (err) {
      const msg = this.extractMessage(err, 'Не удалось отправить ответы агенту.');
      this.error.set(msg);
      throw new Error(msg);
    } finally {
      this.generating.set(false);
    }
  }

  public async applyGeneration(taskId?: string): Promise<void> {
    this.generating.set(true);
    this.error.set(null);
    try {
      const result = await firstValueFrom(
        this.http.post<{ roadmap: PyramidRoadmap; status: PyramidGenerationStatus }>(
          `${API_BASE}/generation/apply`,
          taskId ? { taskId } : {},
        ),
      );
      this.roadmap.set(result.roadmap);
      this.generation.set(result.status);
    } catch (err) {
      const msg = this.extractMessage(err, 'Не удалось применить пирамиду из плана агента.');
      this.error.set(msg);
      throw new Error(msg);
    } finally {
      this.generating.set(false);
    }
  }

  public async reset(): Promise<void> {
    const data = await firstValueFrom(this.http.post<PyramidRoadmap>(`${API_BASE}/reset`, {}));
    this.roadmap.set(data);
  }

  public async updateMeta(input: UpdatePyramidMetaInput): Promise<void> {
    const data = await firstValueFrom(this.http.patch<PyramidRoadmap>(`${API_BASE}/meta`, input));
    this.roadmap.set(data);
  }

  public async createLayer(input: CreatePyramidLayerInput): Promise<void> {
    const data = await firstValueFrom(this.http.post<PyramidRoadmap>(`${API_BASE}/layers`, input));
    this.roadmap.set(data);
  }

  public async updateLayer(id: string, input: UpdatePyramidLayerInput): Promise<void> {
    const data = await firstValueFrom(
      this.http.patch<PyramidRoadmap>(`${API_BASE}/layers/${encodeURIComponent(id)}`, input),
    );
    this.roadmap.set(data);
  }

  public async deleteLayer(id: string): Promise<void> {
    const data = await firstValueFrom(
      this.http.delete<PyramidRoadmap>(`${API_BASE}/layers/${encodeURIComponent(id)}`),
    );
    this.roadmap.set(data);
  }

  public async createBlock(input: CreatePyramidBlockInput): Promise<void> {
    const data = await firstValueFrom(this.http.post<PyramidRoadmap>(`${API_BASE}/blocks`, input));
    this.roadmap.set(data);
  }

  public async updateBlock(id: string, input: UpdatePyramidBlockInput): Promise<void> {
    const data = await firstValueFrom(
      this.http.patch<PyramidRoadmap>(`${API_BASE}/blocks/${encodeURIComponent(id)}`, input),
    );
    this.roadmap.set(data);
  }

  public async deleteBlock(id: string): Promise<void> {
    const data = await firstValueFrom(
      this.http.delete<PyramidRoadmap>(`${API_BASE}/blocks/${encodeURIComponent(id)}`),
    );
    this.roadmap.set(data);
  }

  private extractMessage(err: unknown, fallback: string): string {
    if (err && typeof err === 'object' && 'error' in err) {
      const inner = (err as { error?: { error?: { message?: string }; message?: string } }).error;
      if (inner?.error?.message) return inner.error.message;
      if (inner?.message) return inner.message;
    }
    return fallback;
  }
}
