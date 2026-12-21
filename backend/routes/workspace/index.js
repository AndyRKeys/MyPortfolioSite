import { Router } from 'express';
import tasksRoutes from './tasks.js';

const router = Router();

router.use('/tasks', tasksRoutes);

export default router;
