"use client";

import { useCallback, useEffect, useState } from "react";
import { useWorkspaceContext } from "@/contexts/WorkspaceContext";
import { cancelSubtitleJob, createSubtitleJob, getSubtitleJob, listSubtitleJobs, type NewSubtitleJob } from "@/services/subtitleService";
import type { SubtitleEpisode, SubtitleJob, SubtitleShow } from "@/types/subtitle.types";

/** Jobs for the active workspace, refreshed every few seconds while any is running (and slowly otherwise), plus the open job's episodes. */
export function useSubtitleJobs() {
  const { workspaceId } = useWorkspaceContext();
  const [jobs, setJobs] = useState<SubtitleJob[] | null>(null);
  const [shows, setShows] = useState<SubtitleShow[]>([]);
  const [workerConfigured, setWorkerConfigured] = useState(true);
  const [upscaleConfigured, setUpscaleConfigured] = useState(true);
  const [openJobId, setOpenJobId] = useState<string | null>(null);
  const [episodes, setEpisodes] = useState<SubtitleEpisode[] | null>(null);
  const [isCreating, setIsCreating] = useState(false);

  const refresh = useCallback(async () => {
    if (!workspaceId) return;
    try {
      const r = await listSubtitleJobs(workspaceId);
      setJobs(r.jobs);
      setShows(r.shows ?? []);
      setWorkerConfigured(r.workerConfigured);
      setUpscaleConfigured(r.upscaleConfigured === true);
      if (openJobId) setEpisodes((await getSubtitleJob(openJobId)).episodes);
    } catch {
      // a failed refresh keeps what is on screen; the next one tries again
    }
  }, [workspaceId, openJobId]);

  useEffect(() => {
    setJobs(null);
    void refresh();
  }, [refresh]);

  const anyLive = !!jobs?.some((j) => j.status === "queued" || j.status === "running");
  useEffect(() => {
    const id = setInterval(() => void refresh(), anyLive ? 5000 : 30000);
    return () => clearInterval(id);
  }, [refresh, anyLive]);

  const create = async (job: Omit<NewSubtitleJob, "workspaceId">): Promise<string | null> => {
    if (!workspaceId) return "Choose a workspace first.";
    setIsCreating(true);
    try {
      await createSubtitleJob({ ...job, workspaceId });
      await refresh();
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : "Couldn't start the job.";
    } finally {
      setIsCreating(false);
    }
  };

  const toggle = (jobId: string) => {
    setEpisodes(null);
    setOpenJobId((cur) => (cur === jobId ? null : jobId));
  };
  const cancel = async (jobId: string) => {
    await cancelSubtitleJob(jobId).catch(() => undefined);
    await refresh();
  };

  return { workspaceId, jobs, shows, workerConfigured, upscaleConfigured, openJobId, episodes, isCreating, create, toggle, cancel };
}
