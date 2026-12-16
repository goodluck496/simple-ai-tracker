import { HttpClient } from '@angular/common/http';
import { Injectable, inject, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import type {
  CreatePyramidBlockInput,
  CreatePyramidLayerInput,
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
  public readonly loading = signal(false);
  public readonly error = signal<string | null>(null);

  public async load(): Promise<void> {
    this.loading.set(true);
    this.error.set(null);
    try {
      const data = await firstValueFrom(this.http.get<PyramidRoadmap>(API_BASE));
      this.roadmap.set(data);
    } catch (err) {
      this.error.set(this.extractMessage(err, 'Не удалось загрузить пирамиду роадмапа.'));
    } finally {
      this.loading.set(false);
    }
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
    const data = await firstValueFrom(this.http.patch<PyramidRoadmap>(`${API_BASE}/layers/${encodeURIComponent(id)}`, input));
    this.roadmap.set(data);
  }

  public async deleteLayer(id: string): Promise<void> {
    const data = await firstValueFrom(this.http.delete<PyramidRoadmap>(`${API_BASE}/layers/${encodeURIComponent(id)}`));
    this.roadmap.set(data);
  }

  public async createBlock(input: CreatePyramidBlockInput): Promise<void> {
    const data = await firstValueFrom(this.http.post<PyramidRoadmap>(`${API_BASE}/blocks`, input));
    this.roadmap.set(data);
  }

  public async updateBlock(id: string, input: UpdatePyramidBlockInput): Promise<void> {
    const data = await firstValueFrom(this.http.patch<PyramidRoadmap>(`${API_BASE}/blocks/${encodeURIComponent(id)}`, input));
    this.roadmap.set(data);
  }

  public async deleteBlock(id: string): Promise<void> {
    const data = await firstValueFrom(this.http.delete<PyramidRoadmap>(`${API_BASE}/blocks/${encodeURIComponent(id)}`));
    this.roadmap.set(data);
  }

  public async seed(template: 'sat' | 'blank' = 'sat'): Promise<void> {
    const data = await firstValueFrom(this.http.post<PyramidRoadmap>(`${API_BASE}/seed`, { template }));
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
