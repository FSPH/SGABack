import { Hono } from "hono";
import { ServiceController } from "../controllers/ServiceController.ts";
import authMiddleware from "../utils/authMiddleware.ts";

const services = new Hono();

services.use(authMiddleware);

// Get all services
services.get("/", ServiceController.listAll);

export default services;
