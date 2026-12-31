import { Readable } from 'stream';
import { z } from 'zod';

export const StudyFilesPageSchema = z.object({
    studyId: z.string(),
    fieldIds: z.array(z.string()),
    skip: z.number().int().nonnegative(),
    limit: z.number().int().min(1).max(100),
    search: z.string().optional(),
    sortBy: z.enum(['fileName', 'fileSize', 'uploadedTime', 'property']).optional(),
    property: z.string().optional(),
    propertyType: z.enum(['STRING', 'TIME']).optional(),
    descending: z.boolean().optional(),
    timeZone: z.string().max(100).refine(zone => {
        try {
            new Intl.DateTimeFormat('en', { timeZone: zone });
            return true;
        } catch {
            return false;
        }
    }, 'Invalid time zone').optional(),
    statistics: z.boolean().optional()
});
export type StudyFilesPageInput = z.infer<typeof StudyFilesPageSchema>;

export const FileUploadSchema = z.object({
    createReadStream: z.function({ output: z.instanceof(Readable) }),
    filename: z.string(),
    mimetype: z.string(),
    encoding: z.string(),
    fieldName: z.string()
});
