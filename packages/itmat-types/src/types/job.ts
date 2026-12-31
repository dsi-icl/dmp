import { IBase } from './base';
import type * as mongodb from 'mongodb';

export interface IJobData {
    queryId: string[];
    projectId: string;
    studyId: string;
}

export interface IJob extends IBase {
    name: string;
    nextExecutionTime: number; // when creating jobs, set it to now for immediate executed jobs or a further time; do not be confused if this time is older than the current time.
    period: number | null; // null for oneoff jobs
    type: enumJobType;
    executor: IExecutor | null;
    data: IJobData | JSON | null;
    parameters: JSON | null;
    priority: number;
    history: IJobHistory[]; // by default we will only keep the latest history
    counter: number;
    status: enumJobStatus;
    claim?: { id: string; expiresAt: number; dispatched?: boolean };
}

export interface IJobHistory {
    time: number;
    status: enumJobHistoryStatus;
    errors?: unknown[];
    result?: unknown[];
}

export enum enumJobType {
    DMPAPI = 'DMPAPI',
    STUDY_SUMMARY = 'STUDY_SUMMARY',
    AE = 'AE',
    SYSTEMPROCESS = 'SYSTEMPROCESS',
    LXD = 'LXD',
    LXD_MONITOR = 'LXD_MONITOR'
}

export enum enumJobStatus {
    PENDING = 'PENDING', // oneoff jobs will always be PENDING
    CANCELLED = 'CANCELLED',
    FINISHED = 'FINISHED', // period should be null,
    INUSE = 'INUSE', // for lxd containers
    ERROR = 'ERROR'
}

export enum enumJobHistoryStatus {
    SUCCESS = 'SUCCESS',
    FAILED = 'FAILED'
}

export interface IExecutor {
    id: string;
    path: string; // for DMPAPI, use the trpc router path
    type: string | null;
}


// Job Executor
export interface IJobPollerConfig {
    identity: string; // a string identifying the server; this is just to keep track in mongo
    jobType?: string | readonly enumJobType[]; // if undefined, matches all jobs
    maxConcurrency?: number; // total across all selected types, including result writes
    jobCollection: mongodb.Collection<IJob>; // collection to poll
    pollingInterval?: number; // in ms, defaults to 10 seconds
    action: (document: IJob) => Promise<IJobActionReturn>;// gets called every time there is new document,
    jobSchedulerConfig: IJobSchedulerConfig
}

// define the action return type
export interface IJobActionReturn {
    successful: boolean;
    result?: unknown;
    error?: unknown;
}

export interface IJobSchedulerConfig {
    strategy: enumJobSchedulerStrategy,
    usePriority: boolean,
    // for errored jobs
    reExecuteFailedJobs: boolean,
    failedJobDelayTime: number, // unit timestamps
    maxAttempts: number, // the number of attempts should be stored in history
    jobCollection?: mongodb.Collection<IJob>; // collection to poll
}

export enum enumJobSchedulerStrategy {
    FIFO = 'FIFO'
}
